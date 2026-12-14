import AVFoundation
import CAEC
import Foundation

/// WebRTC's echo canceller (AEC3, the one Chrome runs for `getUserMedia({echoCancellation: true})`),
/// fed what the speaker plays (`render`) and what the mic hears (`capture`), which comes back with
/// Vesper's own voice taken out. Mono, 16 kHz, 10 ms frames. Not thread-safe: one queue drives it.
final class EchoCanceller {
    static let rate = 16_000
    static let frame = rate / 100

    private let handle: OpaquePointer

    /// `tuning`: see vesper_aec_create_tuned (1 stable echo path, 2 given delay, 4 no near-end switch).
    init?(noiseSuppression: Bool = false, tuning: Int = 0, delay: Int = 0) {
        guard let made = vesper_aec_create_tuned(Int32(Self.rate), noiseSuppression ? 1 : 0, Int32(tuning), Int32(delay)) else { return nil }
        handle = made
    }

    deinit { vesper_aec_destroy(handle) }

    /// One 10 ms frame the speaker is playing.
    func render(_ frame: UnsafePointer<Float>) { _ = vesper_aec_render(handle, frame) }

    /// One 10 ms frame of the mic, cleaned in place.
    func capture(_ frame: UnsafeMutablePointer<Float>) { _ = vesper_aec_capture(handle, frame) }

    /// The echo delay AEC3 has found, in ms.
    var delay: Int? {
        let ms = Int(vesper_aec_delay_ms(handle))
        return ms < 0 ? nil : ms
    }
}

/// What the speakers are playing, at 16 kHz, placed on the host clock at the moment it leaves the
/// speaker: sample `n` is the sound at host time `n / 16 000` s. Written by the playback engine's
/// tap, read by the mic's echo stage; anything not written is silence.
final class EchoReference: @unchecked Sendable {
    static let shared = EchoReference()
    private static let size = 1 << 16 // 4 s

    private let lock = NSLock()
    private var ring = [Float](repeating: 0, count: size)
    private var stamps = [Int64](repeating: -1, count: size)
    private var next: Int64 = -1
    /// Host time of the last write: the speaker engine is running while this is recent.
    private var lastWrite: TimeInterval = 0
    private(set) var written: Int64 = -1

    /// Samples that reach the speaker from host time `host` on. Consecutive buffers stay
    /// contiguous; a jump of more than 2 ms starts a new stretch.
    func add(_ samples: UnsafeBufferPointer<Float>, at host: TimeInterval) {
        guard !samples.isEmpty else { return }
        let start = Int64((host * Double(EchoCanceller.rate)).rounded())
        lock.withLock {
            let at = next >= 0 && abs(start - next) <= 32 ? next : start
            for (offset, sample) in samples.enumerated() {
                let index = at + Int64(offset)
                let slot = Int(index & Int64(Self.size - 1))
                ring[slot] = sample
                stamps[slot] = index
            }
            next = at + Int64(samples.count)
            written = max(written, next)
            lastWrite = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        }
    }

    /// The speaker engine just started: its first samples are on their way, so the mic waits for them.
    func expect() {
        lock.withLock { lastWrite = AVAudioTime.seconds(forHostTime: mach_absolute_time()) }
    }

    var playing: Bool {
        lock.withLock { AVAudioTime.seconds(forHostTime: mach_absolute_time()) - lastWrite < 0.3 }
    }

    /// The speaker is running, so the reference for `index` is still coming if not written yet.
    func pending(_ index: Int64) -> Bool {
        lock.withLock {
            AVAudioTime.seconds(forHostTime: mach_absolute_time()) - lastWrite < 0.3 && written < index
        }
    }

    func read(from index: Int64, into frame: UnsafeMutableBufferPointer<Float>) {
        lock.withLock {
            for offset in frame.indices {
                let at = index + Int64(offset)
                let slot = Int(at & Int64(Self.size - 1))
                frame[offset] = stamps[slot] == at ? ring[slot] : 0
            }
        }
    }
}

/// Turns the playback engine's mix into reference samples. Lives on one tap.
final class EchoTap: @unchecked Sendable {
    private let source: AVAudioFormat
    private let mono: AVAudioFormat
    private let target = AVAudioFormat(standardFormatWithSampleRate: Double(EchoCanceller.rate), channels: 1)!
    private let converter: AVAudioConverter
    private let latency: TimeInterval
    private var nextInput: AVAudioPCMBuffer?

    init?(format: AVAudioFormat, latency: TimeInterval) {
        guard format.sampleRate > 0,
              let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1),
              let converter = AVAudioConverter(from: mono, to: target) else { return nil }
        source = format
        self.mono = mono
        self.converter = converter
        self.latency = latency
    }

    func add(_ buffer: AVAudioPCMBuffer, _ time: AVAudioTime) {
        guard time.isHostTimeValid, let data = buffer.floatChannelData, buffer.frameLength > 0,
              let down = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
              let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity:
                AVAudioFrameCount(Double(buffer.frameLength) * target.sampleRate / source.sampleRate) + 64) else { return }
        let count = Int(buffer.frameLength), channels = Int(buffer.format.channelCount)
        down.frameLength = buffer.frameLength
        let mixed = down.floatChannelData![0]
        for index in 0..<count {
            var sum: Float = 0
            for channel in 0..<channels { sum += data[channel][index] }
            mixed[index] = sum / Float(channels)
        }
        nextInput = down
        defer { nextInput = nil }
        let status = converter.convert(to: out, error: nil) { [self] _, state in
            let value = nextInput
            nextInput = nil
            state.pointee = value == nil ? .noDataNow : .haveData
            return value
        }
        guard status != .error, out.frameLength > 0 else { return }
        EchoReference.shared.add(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)),
                                 at: AVAudioTime.seconds(forHostTime: time.hostTime) + latency)
    }

    nonisolated static func block(_ tap: EchoTap) -> AVAudioNodeTapBlock {
        { buffer, time in tap.add(buffer, time) }
    }
}

/// The mic's echo stage, on the capture queue: cuts the mic into 10 ms frames, cleans each against
/// what the speaker played at that moment, and hands cleaned audio on. While Vesper speaks it waits
/// (at most 300 ms) for the speaker's reference to arrive; otherwise it passes straight through.
final class EchoStage {
    /// `defaults write in.vesper.mac echoCancellation -bool NO` turns it off.
    static var enabled: Bool { forced ?? UserDefaults.standard.object(forKey: "echoCancellation") as? Bool ?? true }
    /// `--aec-live-test` switches it without touching the user's settings.
    nonisolated(unsafe) static var forced: Bool?
    /// `--aec-live-test` only: each 10 ms as heard, as played, and as cleaned.
    nonisolated(unsafe) static var record: (@Sendable (_ raw: [Float], _ reference: [Float], _ cleaned: [Float], _ at: Int64) -> Void)?
    /// The reference is fed this many samples ahead of the mic, so the echo never arrives before it.
    nonisolated(unsafe) static var lead: Int64 = 0

    private let aec: EchoCanceller
    private var pending: [Int16] = []
    private var start: Int64 = 0
    private var reference = [Float](repeating: 0, count: EchoCanceller.frame)
    private var mic = [Float](repeating: 0, count: EchoCanceller.frame)
    private(set) var frames = 0
    /// Frames cleaned while the speaker ran: with its reference in time, and without (waited too long).
    private(set) var matched = 0, late = 0, resyncs = 0, chunk = 0
    /// Largest gap between a frame's own timestamp and where it falls on the contiguous timeline, in samples.
    private var drift: Int64 = 0
    /// How far ahead of the mic the reference was, summed over matched frames, in samples.
    private var lead: Int64 = 0

    var stats: String {
        "\(frames) frames, \(matched) against the speaker (reference \(matched > 0 ? Int(lead / Int64(matched)) / 16 : 0) ms ahead), \(late) late, \(resyncs) resyncs, timestamp drift up to \(drift / 16) ms, \(chunk) samples a frame; echo delay \(delay.map { "\($0) ms" } ?? "not found")"
    }

    init?() {
        guard Self.enabled, let aec = EchoCanceller() else { return nil }
        self.aec = aec
    }

    var delay: Int? { aec.delay }

    /// The cleaned audio ready so far (nil while waiting for the speaker's reference).
    func process(_ frame: AudioFrame) -> AudioFrame? {
        let rate = Double(EchoCanceller.rate)
        let index = Int64((frame.time * rate).rounded())
        // Keep mic samples contiguous; a jump of more than 20 ms (a restart) starts over.
        let gap = index - (start + Int64(pending.count))
        if pending.isEmpty || abs(gap) > 320 {
            if !pending.isEmpty { pending.removeAll(keepingCapacity: true); resyncs += 1 }
            start = index
        } else {
            drift = max(drift, abs(gap))
        }
        chunk = frame.data.count / 2
        frame.data.withUnsafeBytes { pending += $0.bindMemory(to: Int16.self) }

        let size = EchoCanceller.frame
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        var out: [Int16] = []
        var used = 0
        let first = start
        while pending.count - used >= size {
            let at = start + Int64(used)
            let end = at + Int64(size)
            let waiting = EchoReference.shared.pending(end + Self.lead)
            if waiting, now - Double(end) / rate < 0.3 { break }
            if waiting { late += 1 } else if EchoReference.shared.playing {
                matched += 1
                lead += EchoReference.shared.written - end
            }
            reference.withUnsafeMutableBufferPointer { EchoReference.shared.read(from: at + Self.lead, into: $0) }
            for offset in 0..<size { mic[offset] = Float(pending[used + offset]) / 32768 }
            let raw = Self.record == nil ? [] : mic
            reference.withUnsafeBufferPointer { aec.render($0.baseAddress!) }
            mic.withUnsafeMutableBufferPointer { aec.capture($0.baseAddress!) }
            Self.record?(raw, reference, mic, at)
            for offset in 0..<size { out.append(Int16(max(-32768, min(32767, (mic[offset] * 32768).rounded())))) }
            used += size
            frames += 1
        }
        if used > 0 {
            pending.removeFirst(used)
            start += Int64(used)
        }
        guard !out.isEmpty else { return nil }
        var energy: Float = 0
        for sample in out {
            let value = Float(sample) / 32768
            energy += value * value
        }
        return AudioFrame(data: out.withUnsafeBytes { Data($0) }, time: Double(first) / rate,
                          rms: sqrt(energy / Float(out.count)))
    }
}
