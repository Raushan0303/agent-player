import AVFoundation
import Foundation

/// `Vesper --aec-test first.wav second.wav voice.wav out.txt`: plays two replies through the
/// speakers, the way Vesper speaks, while the mic is recorded into memory; then runs that recording
/// through the echo canceller (AEC3) and reports, per reply, levels and what Silero would have
/// called speech, before and after. `voice.wav` is mixed into the middle of the second reply,
/// standing in for the user talking over her, to show their voice survives. Only the report is saved.
@MainActor
enum EchoTest {
    /// Samples from a tap, with the host time of the first one.
    private final class Tape: @unchecked Sendable {
        private let lock = NSLock()
        private var samples: [Float] = []
        private var start: UInt64?
        private(set) var rate: Double = 0

        func add(_ buffer: AVAudioPCMBuffer, _ time: AVAudioTime) {
            guard let data = buffer.floatChannelData else { return }
            let count = Int(buffer.frameLength), channels = Int(buffer.format.channelCount)
            var mono = [Float](repeating: 0, count: count)
            for channel in 0..<channels {
                for index in 0..<count { mono[index] += data[channel][index] / Float(channels) }
            }
            lock.withLock {
                if start == nil { start = time.hostTime; rate = buffer.format.sampleRate }
                samples += mono
            }
        }

        var taken: (samples: [Float], start: UInt64, rate: Double) {
            lock.withLock { (samples, start ?? 0, rate) }
        }
    }

    private nonisolated static func queue(_ file: AVAudioFile, on player: AVAudioPlayerNode) {
        player.scheduleFile(file, at: nil, completionHandler: nil)
    }

    private nonisolated static func tap(_ tape: Tape) -> AVAudioNodeTapBlock {
        { buffer, time in tape.add(buffer, time) }
    }

    static func run(_ arguments: [String]) async -> Bool {
        guard let index = arguments.firstIndex(of: "--aec-test"), index + 4 < arguments.count else { return false }
        let out = arguments[index + 4]
        do {
            let report = try await measure(replies: [URL(fileURLWithPath: arguments[index + 1]), URL(fileURLWithPath: arguments[index + 2])],
                                           voice: URL(fileURLWithPath: arguments[index + 3]))
            try report.write(toFile: out, atomically: true, encoding: .utf8)
            return true
        } catch {
            try? "failed: \(error)".write(toFile: out, atomically: true, encoding: .utf8)
            return false
        }
    }

    private static func measure(replies: [URL], voice: URL) async throws -> String {
        let rate = Double(EchoCanceller.rate)
        let engine = AVAudioEngine()
        let files = try replies.map { try AVAudioFile(forReading: $0) }
        let player = AVAudioPlayerNode()
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: files[0].processingFormat)
        let mic = Tape(), speaker = Tape()
        engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: engine.inputNode.outputFormat(forBus: 0), block: tap(mic))
        engine.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: engine.mainMixerNode.outputFormat(forBus: 0), block: tap(speaker))
        try engine.start()
        try await Task.sleep(for: .seconds(3)) // the room alone
        if let volume = ProcessInfo.processInfo.environment["AEC_TEST_VOLUME"].flatMap(Float.init) { player.volume = volume }
        player.play()
        var marks: [UInt64] = []
        for file in files {
            marks.append(mach_absolute_time())
            queue(file, on: player)
            try await Task.sleep(for: .seconds(Double(file.length) / file.processingFormat.sampleRate + 2))
        }
        player.stop()
        engine.inputNode.removeTap(onBus: 0)
        engine.mainMixerNode.removeTap(onBus: 0)
        engine.stop()

        // Both tapes on one 16 kHz timeline, starting with the mic's first sample.
        let heard = mic.taken, played = speaker.taken
        let micAudio = try resample(heard.samples, from: heard.rate, to: rate)
        var reference = [Float](repeating: 0, count: micAudio.count)
        let offset = Int((AVAudioTime.seconds(forHostTime: played.start) - AVAudioTime.seconds(forHostTime: heard.start)) * rate)
        for (index, sample) in try resample(played.samples, from: played.rate, to: rate).enumerated() {
            let at = index + offset
            if at >= 0, at < reference.count { reference[at] = sample }
        }
        // Where each reply is audible: from when it was scheduled to the end of its loud part.
        var spans: [Range<Int>] = []
        for (number, mark) in marks.enumerated() {
            let from = Int((AVAudioTime.seconds(forHostTime: mark) - AVAudioTime.seconds(forHostTime: heard.start)) * rate)
            let to = min(from + Int(Double(files[number].length) / files[number].processingFormat.sampleRate * rate) + Int(0.5 * rate),
                         reference.count)
            let loud = (max(from, 0)..<max(to, 0)).filter { abs(reference[$0]) > 0.01 }
            guard let first = loud.first, let last = loud.last else { throw Failure("reply \(number + 1) never played") }
            spans.append(first..<last + 1)
        }

        // The "user" talks over her in the middle of the second reply, at a normal speaking level.
        let user = try load(voice, rate: rate)
        let second = spans[1]
        let userAt = second.upperBound - user.count - Int(0.3 * rate)
        let gain = Float(pow(10, -24.0 / 20)) / max(rms(user[...]), 1e-6) // about -24 dBFS, like the user's mic
        var mixed = micAudio
        for (index, sample) in user.enumerated() where userAt + index < mixed.count { mixed[userAt + index] += sample * gain }
        let together = userAt..<min(userAt + user.count, second.upperBound)
        let room = 0..<max(spans[0].lowerBound - Int(0.2 * rate), 1)

        var lines = [
            String(format: "mic %d Hz (%.2f s taped), speaker tap %d Hz (%.2f s taped)", Int(heard.rate),
                   Double(heard.samples.count) / heard.rate, Int(played.rate), Double(played.samples.count) / played.rate),
            "per 0.5 s: raw dB > after dB (how much what is left still looks like her voice: 100% = pure echo)",
            String(format: "room (before she speaks): %.1f dBFS", db(micAudio[room])),
            "",
        ]
        for (name, noise) in [("AEC3", false), ("AEC3 + noise suppression", true)] {
            guard let echoOnly = cancel(micAudio, reference: reference, noise: noise),
                  let withUser = cancel(mixed, reference: reference, noise: noise) else { throw Failure("AEC3 did not start") }
            lines.append("\(name) (echo delay found: \(echoOnly.delay.map { "\($0) ms" } ?? "none")):")
            for (number, span) in spans.enumerated() {
                let alone = number == 1 ? span.lowerBound..<userAt : span
                lines += [
                    String(format: "  reply %d (%.1f s, her voice alone): raw %.1f dBFS (%+.1f dB vs room) -> after AEC3 %.1f dBFS (%+.1f dB vs room)",
                           number + 1, Double(alone.count) / rate, db(micAudio[alone]), db(micAudio[alone]) - db(micAudio[room]),
                           db(echoOnly.audio[alone]), db(echoOnly.audio[alone]) - db(micAudio[room])),
                    "    Silero: raw \(speech(micAudio[alone])); after AEC3 \(speech(echoOnly.audio[alone]))",
                    "    every 0.5 s, raw -> after: " + stride(from: span.lowerBound, to: span.upperBound - Int(0.25 * rate), by: Int(0.5 * rate)).map {
                        let part = $0..<min($0 + Int(0.5 * rate), span.upperBound)
                        return String(format: "%.0f>%.0f(%.0f%%)", db(micAudio[part]), db(echoOnly.audio[part]),
                                      100 * likeness(echoOnly.audio, reference, part, delay: echoOnly.delay ?? 0))
                    }.joined(separator: " "),
                ]
            }
            lines += [
                "  user talks over reply 2:",
                "    Silero: raw \(speech(mixed[together])); after AEC3 \(speech(withUser.audio[together]))",
                String(format: "    user's voice %.1f dBFS on its own; of it, after AEC3, %.1f dBFS is left; her echo there: raw %.1f, after AEC3 %.1f dBFS",
                       db(user.map { $0 * gain }[...]),
                       db(together.map { withUser.audio[$0] - echoOnly.audio[$0] }[...]),
                       db(micAudio[together]), db(echoOnly.audio[together])),
                "",
            ]
        }
        return lines.joined(separator: "\n")
    }

    private static func cancel(_ mic: [Float], reference: [Float], noise: Bool) -> (audio: [Float], delay: Int?)? {
        guard let aec = EchoCanceller(noiseSuppression: noise) else { return nil }
        var audio = mic
        let size = EchoCanceller.frame
        var start = 0
        while start + size <= audio.count {
            reference.withUnsafeBufferPointer { aec.render($0.baseAddress! + start) }
            audio.withUnsafeMutableBufferPointer { aec.capture($0.baseAddress! + start) }
            start += size
        }
        return (audio, aec.delay)
    }

    /// "speech windows / all windows, longest run" for 32 ms windows at Silero's 0.7.
    private static func speech(_ audio: ArraySlice<Float>) -> String {
        guard let url = SileroModel.resource, let model = SileroModel(url: url) else { return "no Silero" }
        var hits = 0, total = 0, run = 0, longest = 0
        var start = audio.startIndex
        while start + SileroModel.window <= audio.endIndex {
            let speaking = model.probability(audio[start..<start + SileroModel.window]) >= VoiceActivity.confidence
            hits += speaking ? 1 : 0
            run = speaking ? run + 1 : 0
            longest = max(longest, run)
            total += 1
            start += SileroModel.window
        }
        return "\(hits)/\(total) windows, longest run \(longest)\(longest >= VoiceActivity.startWindows ? " (would count as a person)" : "")"
    }

    /// Best normalized correlation of `audio[part]` with the reference, over lags around the found delay.
    private static func likeness(_ audio: [Float], _ reference: [Float], _ part: Range<Int>, delay: Int) -> Double {
        let center = delay * EchoCanceller.rate / 1000
        var best = 0.0
        for lag in stride(from: max(center - 160, 0), through: center + 1600, by: 8) {
            var cross = 0.0, a = 0.0, b = 0.0
            for index in part where index - lag >= 0 {
                let x = Double(audio[index]), y = Double(reference[index - lag])
                cross += x * y; a += x * x; b += y * y
            }
            if a > 0, b > 0 { best = max(best, abs(cross) / sqrt(a * b)) }
        }
        return best
    }

    /// The lag (samples, may be negative) at which the raw mic best matches the reference.
    private static func bestLag(_ mic: [Float], _ reference: [Float], _ part: Range<Int>) -> (Int, Double) {
        var best = (0, 0.0)
        for lag in stride(from: -4800, through: 4800, by: 4) {
            var cross = 0.0, a = 0.0, b = 0.0
            for index in part where index - lag >= 0 && index - lag < reference.count {
                let x = Double(mic[index]), y = Double(reference[index - lag])
                cross += x * y; a += x * x; b += y * y
            }
            if a > 0, b > 0, abs(cross) / sqrt(a * b) > best.1 { best = (lag, abs(cross) / sqrt(a * b)) }
        }
        return best
    }

    private static func rms(_ audio: ArraySlice<Float>) -> Float {
        guard !audio.isEmpty else { return 0 }
        return sqrt(audio.reduce(0) { $0 + $1 * $1 } / Float(audio.count))
    }

    private static func db(_ audio: ArraySlice<Float>) -> Double { 20 * log10(max(Double(rms(audio)), 1e-6)) }

    /// A sound file as 16 kHz mono samples.
    nonisolated static func wav16k(_ url: URL) throws -> [Float] { try load(url, rate: 16_000) }

    private nonisolated static func load(_ url: URL, rate: Double) throws -> [Float] {
        let file = try AVAudioFile(forReading: url)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else {
            throw Failure("cannot read \(url.lastPathComponent)")
        }
        try file.read(into: buffer)
        let samples = Array(UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength)))
        return try resample(samples, from: file.processingFormat.sampleRate, to: rate)
    }

    nonisolated static func resample(_ samples: [Float], from: Double, to: Double) throws -> [Float] {
        if from == to { return samples }
        guard let source = AVAudioFormat(standardFormatWithSampleRate: from, channels: 1),
              let target = AVAudioFormat(standardFormatWithSampleRate: to, channels: 1),
              let converter = AVAudioConverter(from: source, to: target),
              let input = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)),
              let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(samples.count) * to / from) + 1024)
        else { throw Failure("cannot resample") }
        input.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { input.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        nonisolated(unsafe) var given: AVAudioPCMBuffer? = input
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            guard let next = given else { status.pointee = .endOfStream; return nil }
            given = nil
            status.pointee = .haveData
            return next
        }
        if let error { throw error }
        return Array(UnsafeBufferPointer(start: output.floatChannelData![0], count: Int(output.frameLength)))
    }

    // MARK: - `Vesper --aec-live-test reply.wav out.txt`

    /// Vesper's real mic (Microphone, with its echo stage) and real speaker (PCMPlayback) play the
    /// reply twice with echo cancellation off, then twice with it on. Reports what the mic handed
    /// on while she spoke: level and what Silero calls speech. Only the report is saved.
    static func live(_ arguments: [String]) async -> Bool {
        guard let index = arguments.firstIndex(of: "--aec-live-test"), index + 2 < arguments.count else { return false }
        let out = arguments[index + 2]
        Log.mirror(to: out + ".log")
        var lines: [String] = []
        do {
            let reply = try load(URL(fileURLWithPath: arguments[index + 1]), rate: PCMPlayback.rate)
            let pcm = Data(reply.flatMap { sample -> [UInt8] in
                let value = Int16(max(-32768, min(32767, (sample * 32768).rounded())))
                return [UInt8(truncatingIfNeeded: value), UInt8(truncatingIfNeeded: value >> 8)]
            })
            // AEC_VARIANTS=off,0,40: AEC3 off, then on with the reference that many ms ahead.
            let variants = (ProcessInfo.processInfo.environment["AEC_VARIANTS"] ?? "off,0").split(separator: ",")
            for variant in variants {
                EchoStage.forced = variant != "off"
                EchoStage.lead = Int64(Int(variant) ?? 0) * 16
                lines += try await liveRun(pcm, label: variant == "off" ? "without AEC3" : "WITH AEC3, reference \(variant) ms ahead")
                try await Task.sleep(for: .seconds(1))
            }
        } catch {
            lines.append("failed: \(error)")
        }
        try? lines.joined(separator: "\n").write(toFile: out, atomically: true, encoding: .utf8)
        return true
    }

    private final class Recording: @unchecked Sendable {
        let lock = NSLock()
        var raw: [Float] = [], reference: [Float] = [], cleaned: [Float] = [], at: [Int64] = []
    }

    private static func liveRun(_ pcm: Data, label: String) async throws -> [String] {
        var frames: [AudioFrame] = []
        let recording = Recording()
        EchoStage.record = { raw, reference, cleaned, at in
            recording.lock.withLock {
                recording.raw += raw; recording.reference += reference; recording.cleaned += cleaned; recording.at.append(at)
            }
        }
        defer { EchoStage.record = nil }
        let microphone = Microphone()
        try microphone.start { frames.append($0) }
        try await Task.sleep(for: .seconds(2.5))
        let now = { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }
        var spans: [Range<Double>] = []
        for _ in 0..<2 {
            let playback = PCMPlayback()
            let began = now()
            var finished = false
            playback.observe(started: {}, finished: { _ in finished = true })
            try playback.append(pcm)
            playback.end()
            while !finished, now() - began < 15 { try await Task.sleep(for: .milliseconds(50)) }
            spans.append(began..<now())
            playback.stop()
            try await Task.sleep(for: .seconds(1.5))
        }
        microphone.stop()
        let room = frames.filter { $0.time < spans[0].lowerBound - 0.2 && $0.time > spans[0].lowerBound - 2 }
        var lines = [label + String(format: " (room %.1f dBFS):", level(room))]
        for (number, span) in spans.enumerated() {
            let during = frames.filter { span.contains($0.time) }
            var samples: [Float] = []
            for frame in during {
                frame.data.withUnsafeBytes { samples += $0.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
            }
            lines.append(String(format: "  reply %d: mic while she speaks %.1f dBFS (%+.1f vs room); Silero %@",
                                number + 1, level(during), level(during) - level(room), speech(samples[...])))
        }
        // Same samples before and after AEC3, every 0.5 s while she speaks.
        let (raw, reference, cleaned, at) = recording.lock.withLock { (recording.raw, recording.reference, recording.cleaned, recording.at) }
        // The same recording again, through AEC3 with other settings.
        if EchoStage.forced == true, !at.isEmpty,
           let tunings = ProcessInfo.processInfo.environment["AEC_TUNINGS"]?.split(separator: ",").compactMap({ Int($0) }) {
            let rate = Double(EchoCanceller.rate), size = EchoCanceller.frame
            for tuning in tunings {
                guard let aec = EchoCanceller(tuning: tuning, delay: 47) else { continue }
                var cleaned = raw
                var start = 0
                while start + size <= cleaned.count {
                    reference.withUnsafeBufferPointer { aec.render($0.baseAddress! + start) }
                    cleaned.withUnsafeMutableBufferPointer { aec.capture($0.baseAddress! + start) }
                    start += size
                }
                var line = "  tuning \(tuning):"
                for span in spans {
                    let frames = at.indices.filter { span.contains(Double(at[$0]) / rate) }
                    guard let first = frames.first, let last = frames.last else { continue }
                    let range = first * size..<(last + 1) * size
                    let head = range.lowerBound..<min(range.lowerBound + Int(rate), range.upperBound)
                    line += String(format: " | %.1f -> %.1f dBFS, first second %.1f -> %.1f, Silero %@",
                                   db(raw[range]), db(cleaned[range]), db(raw[head]), db(cleaned[head]), speech(cleaned[range]))
                }
                lines.append(line)
            }
        }
        if EchoStage.forced == true, !at.isEmpty {
            let rate = Double(EchoCanceller.rate), size = EchoCanceller.frame
            for (number, span) in spans.enumerated() {
                let frames = at.indices.filter { span.contains(Double(at[$0]) / rate) }
                guard let first = frames.first, let last = frames.last else { continue }
                let range = first * size..<(last + 1) * size
                var parts: [String] = []
                var start = range.lowerBound
                let step = Int(0.5 * rate)
                while start + step <= range.upperBound {
                    let part = start..<start + step
                    parts.append(String(format: "%.0f>%.0f(%.0f%%)", db(raw[part]), db(cleaned[part]),
                                        100 * likeness(cleaned, reference, part, delay: 0)))
                    start += step
                }
                lines.append(String(format: "  reply %d, same audio: before %.1f dBFS -> after AEC3 %.1f dBFS (her voice in what is left: %.0f%%, in the raw mic: %.0f%%)",
                                    number + 1, db(raw[range]), db(cleaned[range]),
                                    100 * likeness(cleaned, reference, range, delay: 0), 100 * likeness(raw, reference, range, delay: 0)))
                lines.append("    every 0.5 s: " + parts.joined(separator: " "))
                let (lag, score) = bestLag(raw, reference, range)
                lines.append(String(format: "    the echo reaches the mic %.1f ms after its reference time (match %.0f%%)", Double(lag) / 16, score * 100))
            }
        }
        return lines + [""]
    }

    private static func level(_ frames: [AudioFrame]) -> Double {
        let energy = frames.reduce(0.0) { $0 + Double($1.rms * $1.rms) * $1.duration }
        let time = frames.reduce(0.0) { $0 + $1.duration }
        return 10 * log10(max(energy / max(time, 1e-9), 1e-12))
    }

    struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ text: String) { description = text }
    }
}
