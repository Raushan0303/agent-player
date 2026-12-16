import Foundation

struct Transcript: Sendable, Equatable {
    let text: String
    let final: Bool
    /// The name was in it, so it was meant for Vesper even mid-conversation.
    var named = false
    /// Deepgram's confidence in the words (0–1), when it gave one. Room noise comes back unsure.
    var confidence: Double? = nil
}

/// Deepgram's multilingual model sometimes writes Hindi in another Indian script
/// (Gurmukhi, Bengali, Gujarati…). The words are the same; only the letters differ.
enum Script {
    private static let indic = StringTransform(
        "[[:Gurmukhi:][:Bengali:][:Gujarati:][:Oriya:][:Tamil:][:Telugu:][:Kannada:][:Malayalam:]] Any-Devanagari")

    static func devanagari(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: { (0x0980...0x0D7F).contains($0.value) }) else { return text }
        return text.applyingTransform(indic, reverse: false) ?? text
    }
}

struct DeepgramTranscript {
    private struct Result: Decodable {
        struct Channel: Decodable {
            struct Word: Decodable { let word: String; let start: Double; let punctuated_word: String? }
            struct Alternative: Decodable {
                let transcript: String; let languages: [String]?; let confidence: Double?; let words: [Word]?
            }
            let alternatives: [Alternative]
        }
        let type: String?
        let is_final, speech_final, from_finalize: Bool?
        let channel: Channel?
    }

    private struct Kind: Decodable { let type: String? }
    /// Seconds into the stream before which words are Vesper's own voice: the user talked over
    /// her reply then (see `DeepgramSTT.ignore`).
    var since: Double?
    private var committed: [String] = []

    init(since: Double? = nil) { self.since = since }

    private var sureness: [Double] = []

    private static func mean(_ values: [Double]) -> Double? {
        values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
    }

    mutating func consume(_ data: Data, pushToTalk: Bool = false) throws -> Transcript? {
        // Metadata, SpeechStarted and UtteranceEnd have other shapes ("channel" is an array).
        let kind = try JSONDecoder().decode(Kind.self, from: data).type
        if kind == "Error" { throw ServiceError.unavailable }
        // No new words for utterance_end_ms. Unlike speech_final this survives room noise.
        if kind == "UtteranceEnd" {
            if pushToTalk { return nil }
            return committed.isEmpty ? nil : Transcript(text: committed.joined(separator: " "), final: true,
                                                        confidence: Self.mean(sureness))
        }
        guard kind == nil || kind == "Results" else { return nil }
        let result = try JSONDecoder().decode(Result.self, from: data)
        guard let alternative = result.channel?.alternatives.first else { return nil }
        var spoken = alternative.transcript
        if let since, let timed = alternative.words {
            spoken = timed.filter { $0.start >= since }.map { $0.punctuated_word ?? $0.word }.joined(separator: " ")
        }
        let words = Script.devanagari(spoken)
        // Only the language codes, never the words: shows when Hindi was heard as something else.
        if result.is_final == true, let other = alternative.languages?.filter({ $0 != "hi" && $0 != "en" }), !other.isEmpty {
            Log.note("deepgram: heard as \(other.joined(separator: ", "))")
        }
        let phrase = firstText(words)
        let text = (committed + [phrase].compactMap { $0 }).joined(separator: " ")
        let sure = phrase == nil ? nil : alternative.confidence
        let confidence = Self.mean(sureness + [sure].compactMap { $0 })
        if result.is_final == true, let phrase {
            committed.append(phrase)
            if let sure { sureness.append(sure) }
        }
        // Fn owns the boundary. Accumulate across pauses until Deepgram acknowledges Finalize.
        if pushToTalk {
            if result.from_finalize == true { return Transcript(text: text, final: true, named: true) }
            return text.isEmpty ? nil : Transcript(text: text, final: false, named: true)
        }
        guard !text.isEmpty else { return nil }
        // is_final finalizes a segment, speech_final ends the utterance, and so does the answer to
        // Finalize, sent when Silero and Smart Turn already ended the turn (VoiceInput.turnEnds).
        let ended = result.from_finalize == true || (result.speech_final ?? (result.is_final == true))
        return Transcript(text: text, final: ended, confidence: confidence)
    }

}

@MainActor
final class DeepgramSTT {
    private let socket: URLSessionWebSocketTask
    private let audio: AsyncStream<URLSessionWebSocketTask.Message>.Continuation
    private var sender: Task<Void, Never>?
    private var receiver: Task<Void, Never>?
    private var transcript = DeepgramTranscript()

    /// Words Deepgram should expect: Vesper, the projects, then app names, most likely first.
    /// Deepgram refuses the whole stream past 500 tokens of keyterms (about 480 characters
    /// of app names passed, 650 failed), so the list stops short of that.
    nonisolated static func keyterms(_ wanted: [String], budget: Int = 420) -> [String] {
        var seen: Set<String> = [], terms: [String] = [], used = 0
        // "खोलो" as a keyterm: without it "calculator kholo" streamed back as "calculator column".
        for term in ["Vesper", "खोलो"] + wanted {
            let clean = term.trimmingCharacters(in: .whitespaces)
            guard !clean.isEmpty, seen.insert(clean.lowercased()).inserted else { continue }
            guard used + clean.utf8.count <= budget else { continue }
            used += clean.utf8.count
            terms.append(clean)
        }
        return terms
    }

    nonisolated static func endpoint(projects: [String]) -> URL {
        var url = URLComponents(string: "wss://api.deepgram.com/v1/listen")!
        // Hindi only: it writes English words in English and Hindi in Devanagari. "multi" wrote
        // Hindi in Kannada or Telugu letters and heard "kholo" as "colon", even with language hints.
        let options = [("model", "nova-3"), ("language", "hi"), ("interim_results", "true"),
                       ("endpointing", "500"), ("utterance_end_ms", "1000"),
                       ("smart_format", "true"), ("encoding", "linear16"),
                       ("sample_rate", "16000")]
        let terms = keyterms(projects)
        url.queryItems = options.map { URLQueryItem(name: $0, value: $1) }
            + terms.map { URLQueryItem(name: "keyterm", value: $0) }
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        return url.url!
    }

    /// Opens the socket at once. Until `activate` it is a spare: no audio goes, only a KeepAlive
    /// every 4 s, so the next turn doesn't wait ~1.4 s for the connection (measured from India).
    /// Deepgram held such a socket for minutes and heard the first words after it +0.16 s late.
    let projects: [String]
    private(set) var alive = true
    private(set) var active = false
    /// A spare that died (network, Deepgram closed it). An active one reports nil instead.
    var onDead: () -> Void = {}
    private var report: (@MainActor (Transcript?) -> Void)?
    private var stripWake = false
    private var continuous = false
    private var pushToTalk = false
    private var keeper: Task<Void, Never>?
    // The stream's own clock (seconds of audio sent) against the mic's host time.
    private var sent = 0.0
    /// Seconds of audio actually written to the socket (`sent` counts what was queued).
    private var wire = 0.0
    private var marks: [(stream: Double, host: TimeInterval)] = []
    private var expected: TimeInterval?
    private var since: Double?
    /// A cut-off asked for before the replayed audio reached the stream.
    private var cutoff: TimeInterval?

    init(key: String, projects: [String]) {
        self.projects = projects
        var request = URLRequest(url: Self.endpoint(projects: projects), timeoutInterval: 12)
        request.setValue("Token \(key)", forHTTPHeaderField: "Authorization")
        let socket = Transport.session.webSocketTask(with: request)
        self.socket = socket
        let (stream, continuation) = AsyncStream<URLSessionWebSocketTask.Message>.makeStream(bufferingPolicy: .bufferingOldest(3000)) // 10 ms frames: 30 s
        audio = continuation
        socket.resume()
        let opening = ProcessInfo.processInfo.systemUptime
        socket.sendPing { error in
            guard error == nil else { return }
            Log.note("deepgram: socket open in \(Int((ProcessInfo.processInfo.systemUptime - opening) * 1000)) ms")
        }
        sender = Task { [weak self] in
            do {
                for await message in stream {
                    try Task.checkCancellation()
                    try await socket.send(message)
                    if case .data(let bytes) = message { self?.wire += Double(bytes.count) / 32_000 }
                }
            } catch {
                if !Task.isCancelled { self?.failed() }
            }
        }
        keeper = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(4)) } catch { return }
                guard let self, !active else { return }
                audio.yield(.string(#"{"type":"KeepAlive"}"#))
            }
        }
        receiver = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let data: Data
                    switch try await socket.receive() {
                    case .string(let line): data = Data(line.utf8)
                    case .data(let bytes): data = bytes
                    @unknown default: continue
                    }
                    try Task.checkCancellation()
                    guard let self, active, let report else { continue }
                    lag(data)
                    guard let update = try transcript.consume(data, pushToTalk: pushToTalk) else { continue }
                    if pushToTalk {
                        report(update)
                        if update.final { return }
                        continue
                    }
                    if update.final { transcript = DeepgramTranscript(since: since) }
                    // In a conversation the name can come anywhere ("what's left, Vesper?");
                    // in a single turn it opens the sentence and only what follows counts.
                    let text = !stripWake ? update.text
                        : continuous ? WakeWord.removingName(update.text) : WakeWord.removingInvocation(update.text)
                    // A pause after the name can end the first segment. Keep
                    // this socket open until there is an actual question.
                    if text.isEmpty { continue }
                    report(Transcript(text: text, final: update.final,
                                      named: continuous && WakeWord.matches(update.text),
                                      confidence: update.confidence))
                    if update.final && !continuous { return }
                }
            } catch {
                if !Task.isCancelled { self?.failed() }
            }
        }
    }

    /// With `continuous` the socket outlives the first answer: every final is reported
    /// and the words start over, so one stream carries a whole conversation.
    convenience init(key: String, projects: [String], stripWake: Bool, continuous: Bool = false, pushToTalk: Bool = false,
                     report: @escaping @MainActor (Transcript?) -> Void) {
        self.init(key: key, projects: projects)
        activate(stripWake: stripWake, continuous: continuous, pushToTalk: pushToTalk, report: report)
    }

    /// The spare becomes this turn's stream.
    func activate(stripWake: Bool, continuous: Bool = false, pushToTalk: Bool = false,
                  report: @escaping @MainActor (Transcript?) -> Void) {
        self.stripWake = stripWake
        self.continuous = continuous
        self.pushToTalk = pushToTalk
        self.report = report
        active = true
        keeper?.cancel()
        if !alive { report(nil) }
    }

    private func failed() {
        guard alive else { return }
        alive = false
        if active { report?(nil) } else { onDead() }
    }

    /// Forgets the words heard so far, e.g. Vesper's own voice coming back through the mic.
    func flush() {
        transcript = DeepgramTranscript(since: since)
    }

    /// The user began talking over Vesper at `time` (host time): words that started before it are
    /// her reply coming back through the mic, so they are dropped, even mid-sentence.
    func ignore(before time: TimeInterval) {
        cutoff = time
        applyCutoff()
    }

    private func applyCutoff() {
        guard let time = cutoff, let mark = marks.last(where: { $0.host <= time }) ?? marks.first else { return }
        cutoff = nil
        since = max(0, mark.stream + (time - mark.host))
        // Segments already final are older than that: all Vesper's voice.
        transcript = DeepgramTranscript(since: since)
    }

    /// Mic audio, stamped with when it was heard.
    func append(_ data: Data, at time: TimeInterval) {
        if expected.map({ abs($0 - time) > 0.03 }) ?? true {
            marks.append((sent, time))
            if marks.count > 64 { marks.removeFirst() }
            if cutoff != nil { applyCutoff() }
        }
        let duration = Double(data.count) / 32_000
        expected = time + duration
        sent += duration
        append(data)
    }

    func append(_ data: Data) {
        if case .dropped = audio.yield(.data(data)) { socket.cancel(with: .goingAway, reason: nil) }
    }

    /// Enqueued behind the last PCM buffer, even when the socket is still opening.
    func finalize() {
        audio.yield(.string(#"{"type":"Finalize"}"#))
        audio.finish()
    }

    private struct Timing: Decodable { let start: Double?; let duration: Double?; let is_final: Bool? }

    /// On each final, how far behind the audio it came: waiting in our queue, then at Deepgram.
    private func lag(_ data: Data) {
        guard let timing = try? JSONDecoder().decode(Timing.self, from: data), timing.is_final == true,
              let start = timing.start, let duration = timing.duration else { return }
        let queued = max(0, sent - wire), behind = max(0, wire - (start + duration))
        Log.note(String(format: "deepgram: final %d ms behind the audio (%d ms in our queue)",
                        Int((queued + behind) * 1000), Int(queued * 1000)))
    }

    /// Conversation: Deepgram closes the words so far now (their final comes back marked
    /// from_finalize) and the stream stays open for the next turn.
    func endSentence() {
        audio.yield(.string(#"{"type":"Finalize"}"#))
    }

    func stop() {
        alive = false
        keeper?.cancel()
        sender?.cancel()
        receiver?.cancel()
        audio.finish()
        socket.cancel(with: .normalClosure, reason: nil)
    }
}
