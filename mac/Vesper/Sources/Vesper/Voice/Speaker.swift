import AVFoundation
import Foundation

@MainActor
final class Speaker: NSObject, AVAudioPlayerDelegate, AVSpeechSynthesizerDelegate {
    private let credentials: VoiceCredentials
    private var player: AVAudioPlayer?
    private var synth: AVSpeechSynthesizer?
    private var fetch: Task<Void, Never>?
    private var completion: (() -> Void)?
    private var started: (() -> Void)?
    private var pcm: PCMPlayback?
    private var text = ""
    private var next: CloudVoice?

    init(credentials: VoiceCredentials) {
        self.credentials = credentials
    }

    func say(_ text: String, voice: Voice, started: @escaping () -> Void, finished: @escaping () -> Void) {
        stop()
        completion = finished
        self.started = started
        self.text = text
        next = .elevenLabs(voice)
        advance()
    }

    // Missing credentials, HTTP failures, invalid audio and failed playback all
    // advance the same chain. Cancellation must never trigger another provider.
    private func began() {
        started?()
        started = nil
    }

    private func advance() {
        pcm?.stop()
        pcm = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        guard let provider = next else {
            speakLocally()
            return
        }
        next = provider.fallback
        let credential = provider.credential(in: credentials)
        // The speaker wakes while the request is still on its way, not when the first sound arrives.
        let playback = PCMPlayback()
        playback.observe(started: { [weak self, weak playback] in
            guard let self, let playback, pcm === playback else { return }
            Log.note("voice: \(provider.name)")
            began()
        }, finished: { [weak self, weak playback] report in
            guard let self, let playback, pcm === playback else { return }
            Log.note("voice: \(report)")
            let callback = completion
            stop()
            callback?()
        })
        pcm = playback
        fetch = Task { [weak self] in
            let key = await credential.value
            guard let self, !Task.isCancelled else { return }
            guard let key else { Log.note("voice: no ElevenLabs key"); advance(); return }
            do {
                let request = try provider.request(text: text, key: key)
                try await Self.stream(request, into: playback)
                try Task.checkCancellation()
                playback.end()
            } catch {
                guard !Task.isCancelled, pcm === playback else { return }
                // A reply that already started ends with what arrived; it is never repeated in another voice.
                if started == nil {
                    Log.note("voice: \(provider.name) cut off (\(Self.reason(error)))")
                    playback.end()
                    return
                }
                Log.note("voice: \(provider.name) failed (\(Self.reason(error))), trying the next")
                advance()
            }
        }
    }

    private static func reason(_ error: Error) -> String {
        if case ServiceError.status(let code) = error { return "HTTP \(code)" }
        if let error = error as? URLError { return "network \(error.code.rawValue)" }
        return String(describing: type(of: error))
    }

    /// The download runs off the main actor and hands the player 100 ms of 24 kHz mono PCM at a
    /// time, keeping sample alignment across packets. Nothing here waits for the main thread.
    @concurrent
    private static func stream(_ request: URLRequest, into playback: PCMPlayback) async throws {
        let (bytes, response) = try await Transport.session.bytes(for: request)
        defer { bytes.task.cancel() }
        try Transport.validate(response)
        if response.mimeType?.contains("json") == true { throw ServiceError.invalidResponse }
        var chunk = Data(capacity: 4800)
        for try await byte in bytes {
            chunk.append(byte)
            if chunk.count == 4800 {
                try Task.checkCancellation()
                try playback.append(chunk)
                chunk.removeAll(keepingCapacity: true)
            }
        }
        guard chunk.count.isMultiple(of: 2) else { throw ServiceError.invalidResponse }
        try Task.checkCancellation()
        if !chunk.isEmpty { try playback.append(chunk) }
    }

    private func speakLocally() {
        let speech = AVSpeechSynthesizer()
        synth = speech
        speech.delegate = self
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.localVoice(for: text)
        Log.note("voice: Apple \(utterance.voice?.name ?? "default")")
        speech.speak(utterance)
    }

    /// The last resort is still an Indian voice. Only Lekha (Hindi) can read Devanagari; otherwise
    /// an Indian man: Aman or Rishi (English, India).
    private static func localVoice(for text: String) -> AVSpeechSynthesisVoice? {
        if text.unicodeScalars.contains(where: { (0x0900...0x097F).contains($0.value) }),
           let hindi = AVSpeechSynthesisVoice(language: "hi-IN") { return hindi }
        let indian = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "en-IN" }
        for name in ["Aman", "Rishi"] {
            if let voice = indian.filter({ $0.name == name }).max(by: { $0.quality.rawValue < $1.quality.rawValue }) {
                return voice
            }
        }
        return AVSpeechSynthesisVoice(language: "en-IN") ?? AVSpeechSynthesisVoice(language: "hi-IN")
    }

    /// The user started talking over the reply: the sound pauses where it is, mid-word.
    func hold() {
        pcm?.hold()
        synth?.pauseSpeaking(at: .immediate)
    }

    /// Nothing was said after all: the reply goes on from the same sample.
    func resume() {
        pcm?.resume()
        synth?.continueSpeaking()
    }

    func stop() {
        completion = nil
        started = nil
        pcm?.stop()
        pcm = nil
        text = ""
        next = nil
        fetch?.cancel()
        fetch = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        synth?.delegate = nil
        synth?.stopSpeaking(at: .immediate)
        synth = nil
    }

    private func finish(_ id: ObjectIdentifier, success: Bool = true) {
        guard player.map(ObjectIdentifier.init) == id || synth.map(ObjectIdentifier.init) == id else { return }
        if !success { advance(); return }
        let callback = completion
        stop()
        callback?()
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let id = ObjectIdentifier(player)
        Task { @MainActor [weak self] in self?.finish(id, success: flag) }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        let id = ObjectIdentifier(player)
        Task { @MainActor [weak self] in self?.finish(id, success: false) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(synthesizer)
        Task { @MainActor [weak self] in
            if self?.synth.map(ObjectIdentifier.init) == id { self?.began() }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(synthesizer)
        Task { @MainActor [weak self] in self?.finish(id) }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(synthesizer)
        Task { @MainActor [weak self] in self?.finish(id) }
    }
}

/// Narrator voices hold a full stop for most of a second and a comma for about half of one, which
/// sounds like the voice breaking. A person talking pauses well under half a second, so longer
/// silences are shortened. Silence is judged in 10 ms blocks; speech is never touched.
struct PauseTrimmer {
    static let block = 240
    /// -45 dBFS RMS: below every voiced sound and soft consonant in ElevenLabs' output.
    static let threshold: Float = 0.0056
    /// Frames of silence kept inside a reply (400 ms) and before its first word (50 ms).
    var longest = 9_600
    var leading = 1_200
    private var run = 0
    private var spoken = false
    private var carry: [Float] = []
    private(set) var removed = 0

    /// The samples to play. A partial block waits for the next call unless this is the last one.
    mutating func pass(_ samples: [Float], last: Bool = false) -> [Float] {
        let input = carry + samples
        var out: [Float] = []
        out.reserveCapacity(input.count)
        var i = 0
        while i + Self.block <= input.count || (last && i < input.count) {
            let end = min(i + Self.block, input.count)
            var energy: Float = 0
            for j in i..<end { energy += input[j] * input[j] }
            if (energy / Float(end - i)).squareRoot() < Self.threshold {
                run += end - i
                if run <= (spoken ? longest : leading) { out.append(contentsOf: input[i..<end]) } else { removed += end - i }
            } else {
                run = 0
                spoken = true
                out.append(contentsOf: input[i..<end])
            }
            i = end
        }
        carry = Array(input[i...])
        return out
    }
}

/// One reply's audio. The download task converts, trims and schedules it on a queue of its own,
/// so a busy main thread or a busy Mac (a video render on every core) can't open holes in a word.
/// A cancelled reply's callbacks are ignored by the speaker, so it can't finish a later one.
final class PCMPlayback: @unchecked Sendable {
    struct Report: Sendable, CustomStringConvertible {
        var played = 0.0, trimmed = 0.0, gap = 0.0
        var gaps = 0
        var description: String {
            let base = String(format: "played %.1f s, pauses cut %.1f s", played, trimmed)
            return gaps == 0 ? base + ", no gaps" : base + String(format: ", %d gaps (%.0f ms)", gaps, gap * 1000)
        }
    }

    static let rate = 24_000.0
    /// `--speak-test --muted`: the engine runs at zero volume.
    nonisolated(unsafe) static var muted = false
    /// Sound starts once 300 ms is waiting. ElevenLabs sends audio several times faster than it
    /// plays, so this costs a few tens of milliseconds and rides out a 300 ms stall.
    static let prebuffer: AVAudioFrameCount = 7_200

    private let queue = DispatchQueue(label: "in.vesper.speech", qos: .userInteractive)
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
    // Everything below is touched only on `queue`.
    private var trimmer = PauseTrimmer()
    private var waiting: [AVAudioPCMBuffer] = []
    private var waitingFrames: AVAudioFrameCount = 0
    private var queued = 0
    private var timeline: AVAudioFramePosition = 0
    private var report = Report()
    private var booted = false, playing = false, ended = false, stopped = false
    /// Paused because the user started talking over it.
    private var held = false
    private var dry: DispatchTime?
    // What is being played, for the barge-in detector (see BargeIn).
    private let reference = BandAnalyzer(rate: rate)
    private var referenced: AVAudioFramePosition = 0
    private var referenceFrames = 0
    private var latency = 0.0
    private var ticks = 0
    private var id: ObjectIdentifier { ObjectIdentifier(self) }
    private var onStart: (@MainActor @Sendable () -> Void)?
    private var onFinish: (@MainActor @Sendable (Report) -> Void)?

    init() {
        queue.async { [self] in try? boot() }
    }

    func observe(started: @escaping @MainActor @Sendable () -> Void, finished: @escaping @MainActor @Sendable (Report) -> Void) {
        queue.async { [self] in
            onStart = started
            onFinish = finished
        }
    }

    private func boot() throws {
        if !booted {
            booted = true
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            if Self.muted { engine.mainMixerNode.outputVolume = 0 }
            engine.prepare()
            try engine.start()
            latency = engine.outputNode.presentationLatency
            // What the speakers play, for the mic's echo canceller (EchoCanceller.swift).
            if EchoStage.enabled, let tap = EchoTap(format: engine.mainMixerNode.outputFormat(forBus: 0), latency: latency) {
                engine.mainMixerNode.installTap(onBus: 0, bufferSize: 480, format: nil, block: EchoTap.block(tap))
                EchoReference.shared.expect()
            }
            BargeIn.shared.began(id)
        }
        guard engine.isRunning else { throw VoiceIssue.device }
    }

    /// 16-bit little-endian mono PCM, any even number of bytes.
    func append(_ data: Data) throws {
        try queue.sync {
            guard !stopped else { throw CancellationError() }
            try boot()
            var samples = [Float](repeating: 0, count: data.count / 2)
            data.withUnsafeBytes { raw in
                for i in samples.indices {
                    samples[i] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self))) / 32768
                }
            }
            enqueue(trimmer.pass(samples))
        }
    }

    /// No more audio is coming: play what is waiting, then finish.
    func end() {
        queue.async { [self] in
            guard !stopped, !ended else { return }
            ended = true
            if booted, engine.isRunning {
                enqueue(trimmer.pass([], last: true))
                start()
            }
            finishIfDone()
        }
    }

    func stop() {
        queue.async { [self] in
            stopped = true
            onStart = nil
            onFinish = nil
            waiting = []
            if playing { node.stop() }
            if booted { engine.stop() }
            BargeIn.shared.ended(id)
        }
    }

    func hold() {
        queue.async { [self] in
            guard !held, !stopped else { return }
            held = true
            if playing { node.pause() }
            BargeIn.shared.hold(id)
        }
    }

    func resume() {
        queue.async { [self] in
            guard held, !stopped else { return }
            held = false
            guard playing else { return }
            node.play()
            tick()
        }
    }

    private func enqueue(_ samples: [Float]) {
        guard !samples.isEmpty,
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = buffer.frameCapacity
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: samples.count) }
        report.played += Double(samples.count) / Self.rate
        if playing { schedule(buffer); return }
        waiting.append(buffer)
        waitingFrames += buffer.frameLength
        if waitingFrames >= Self.prebuffer { start() }
    }

    private func start() {
        guard !playing, !waiting.isEmpty else { return }
        waiting.forEach(schedule)
        waiting = []
        waitingFrames = 0
        if !held { node.play() }
        playing = true
        tick()
        if let dry {
            report.gap += Double(DispatchTime.now().uptimeNanoseconds - dry.uptimeNanoseconds) / 1e9
            self.dry = nil
        }
        if let started = onStart {
            onStart = nil
            Task { @MainActor in started() }
        }
    }

    private func schedule(_ buffer: AVAudioPCMBuffer) {
        // The node's clock keeps running when it has nothing left: a clock past everything
        // scheduled so far means the listener just heard silence in the middle of a word.
        if playing, let now = node.lastRenderTime, let at = node.playerTime(forNodeTime: now) {
            let heard = AVAudioFramePosition(Double(at.sampleTime) * Self.rate / at.sampleRate)
            if heard > timeline + 480 {
                report.gaps += 1
                report.gap += Double(heard - timeline) / Self.rate
                timeline = heard
            }
        }
        listen(to: buffer, at: timeline)
        timeline += AVAudioFramePosition(buffer.frameLength)
        queued += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            queue.async {
                self.queued -= 1
                if self.queued == 0, self.playing, !self.ended, !self.stopped {
                    // Out of sound mid-reply: wait for another 300 ms, so a slow network gives one
                    // pause instead of a stutter on every packet.
                    self.node.pause()
                    self.playing = false
                    self.report.gaps += 1
                    self.dry = .now()
                }
                self.finishIfDone()
            }
        }
    }

    /// The detector gets the exact sound, at its place on the player's timeline. A stretch the
    /// player spent dry counts as silence.
    private func listen(to buffer: AVAudioPCMBuffer, at position: AVAudioFramePosition) {
        var frames: [[Float]] = []
        if position > referenced {
            let silence = [Float](repeating: 0, count: Int(position - referenced))
            silence.withUnsafeBufferPointer { reference.push($0) { bands, _ in frames.append(bands) } }
        }
        if let channel = buffer.floatChannelData?[0] {
            reference.push(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))) { bands, _ in frames.append(bands) }
        }
        referenced = max(referenced, position) + AVAudioFramePosition(buffer.frameLength)
        guard !frames.isEmpty else { return }
        BargeIn.shared.play(frames, from: referenceFrames, for: id)
        referenceFrames += frames.count
    }

    /// Every 50 ms while sound plays: which sample is reaching the speaker now.
    private func tick() {
        ticks &+= 1
        let current = ticks
        queue.asyncAfter(deadline: .now() + 0.02) { [weak self] in self?.step(current) }
    }

    private func step(_ current: Int) {
        guard current == ticks, playing, !held, !stopped else { return }
        if let now = node.lastRenderTime, now.isHostTimeValid, let at = node.playerTime(forNodeTime: now) {
            let position = Double(at.sampleTime) * Self.rate / at.sampleRate
            let host = AVAudioTime.seconds(forHostTime: now.hostTime) + latency
            BargeIn.shared.anchor(position: position, host: host, for: id)
        }
        queue.asyncAfter(deadline: .now() + 0.05) { [weak self] in self?.step(current) }
    }

    private func finishIfDone() {
        guard ended, queued == 0, waiting.isEmpty, !stopped, let finished = onFinish else { return }
        onFinish = nil
        BargeIn.shared.ended(id)
        report.trimmed = Double(trimmer.removed) / Self.rate
        let report = report
        Task { @MainActor in finished(report) }
    }
}
