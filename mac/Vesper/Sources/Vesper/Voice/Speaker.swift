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
        fetch = Task { [weak self] in
            let key = await credential.value
            guard let self, !Task.isCancelled else { return }
            guard let key else { Log.note("voice: no ElevenLabs key"); advance(); return }
            do {
                let request = try provider.request(text: text, key: key)
                let playback = PCMPlayback()
                pcm = playback
                playback.finished = { [weak self] in
                    guard let self else { return }
                    let callback = completion
                    stop()
                    callback?()
                }
                var first = true
                try await Self.stream(request) { [weak self] data in
                    guard let self, pcm === playback else { throw CancellationError() }
                    try playback.append(data)
                    if first { first = false; Log.note("voice: \(provider.name)") }
                    began()
                }
                try Task.checkCancellation()
                try playback.end()
            } catch {
                guard !Task.isCancelled else { return }
                // A reply that already started ends with what arrived; it is never repeated in another voice.
                if started == nil {
                    Log.note("voice: \(provider.name) cut off (\(Self.reason(error)))")
                    if pcm == nil { return }
                    do { try pcm?.end() } catch {
                        let callback = completion
                        stop()
                        callback?()
                    }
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

    /// Network reads and byte assembly stay off the main actor. Schedule ~32 ms
    /// of mono 24 kHz PCM at a time, preserving sample alignment across packets.
    @concurrent
    private static func stream(_ request: URLRequest,
                               deliver: @MainActor @Sendable (Data) throws -> Void) async throws {
        let (bytes, response) = try await Transport.session.bytes(for: request)
        defer { bytes.task.cancel() }
        try Transport.validate(response)
        if response.mimeType?.contains("json") == true { throw ServiceError.invalidResponse }
        var chunk = Data(capacity: 1536)
        for try await byte in bytes {
            chunk.append(byte)
            if chunk.count == 1536 {
                try Task.checkCancellation()
                try await deliver(chunk)
                chunk.removeAll(keepingCapacity: true)
            }
        }
        guard chunk.count.isMultiple(of: 2) else { throw ServiceError.invalidResponse }
        try Task.checkCancellation()
        if !chunk.isEmpty { try await deliver(chunk) }
    }

    private func speakLocally() {
        let speech = AVSpeechSynthesizer()
        synth = speech
        speech.delegate = self
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.localVoice
        Log.note("voice: Apple \(utterance.voice?.name ?? "default")")
        speech.speak(utterance)
    }

    /// The last resort is still an Indian man's voice: Aman or Rishi (English, India).
    private static var localVoice: AVSpeechSynthesisVoice? {
        let indian = AVSpeechSynthesisVoice.speechVoices().filter { $0.language == "en-IN" }
        for name in ["Aman", "Rishi"] {
            if let voice = indian.filter({ $0.name == name }).max(by: { $0.quality.rawValue < $1.quality.rawValue }) {
                return voice
            }
        }
        return AVSpeechSynthesisVoice(language: "en-IN") ?? AVSpeechSynthesisVoice(language: "hi-IN")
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

/// Each reply owns its playback queue. A cancelled queue cannot finish a later reply.
@MainActor
private final class PCMPlayback {
    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
    private var queued = 0
    private var ended = false
    private var playing = false
    var finished: (() -> Void)?

    func append(_ data: Data) throws {
        let count = data.count / 2
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.floatChannelData?[0] else { throw VoiceIssue.device }
        buffer.frameLength = buffer.frameCapacity
        data.withUnsafeBytes { bytes in
            for i in 0..<count {
                let sample = bytes.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                samples[i] = Float(Int16(littleEndian: sample)) / 32768
            }
        }
        if !playing {
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            try engine.start()
        }
        guard engine.isRunning else { throw VoiceIssue.device }
        queued += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.queued -= 1
                if self.ended && self.queued == 0 { self.finished?() }
            }
        }
        if !playing {
            node.play()
            playing = true
        }
    }

    func end() throws {
        guard playing, engine.isRunning else { throw VoiceIssue.device }
        ended = true
        if queued == 0 { finished?() }
    }

    func stop() {
        finished = nil
        if playing { node.stop() }
        engine.stop()
    }
}
