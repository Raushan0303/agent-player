import AVFoundation
import Speech

enum WakeWord {
    static let names = ["Vesper", "Whisper", "Visper", "Wesper", "Vesbar", "Bhesper"]
    private static let variants = Set(names.map { $0.lowercased() } + [
        "vespar", "vespper", "vespur", "vesber", "vespor", "wespar", "vespered", "visperd", "वेस्पर", "विस्पर", "व्हिस्पर", "वेसपर", "विसपर", "वैस्पर"
    ])

    static func matches(_ text: String) -> Bool {
        text.split { !$0.isLetter }.contains { variants.contains($0.lowercased()) }
    }

    /// The words without the name, wherever it was said: "what's left, Vesper?" → "what's left".
    static func removingName(_ text: String) -> String {
        let kept = text.split(whereSeparator: \.isWhitespace).filter { token in
            let word = token.filter(\.isLetter).lowercased()
            return word.isEmpty || !variants.contains(word)
        }
        let joined = kept.joined(separator: " ")
        let trimmed = joined.drop { $0.isWhitespace || $0.isPunctuation }
        return String(trimmed.reversed().drop { $0.isWhitespace || $0 == "," }.reversed())
    }

    static func removingInvocation(_ text: String) -> String {
        guard let name = text.split(whereSeparator: { !$0.isLetter })
            .first(where: { variants.contains($0.lowercased()) }) else { return text }
        return String(text[name.endIndex...].drop { $0.isWhitespace || $0.isPunctuation })
    }
}

enum VoiceIssue: Error {
    case microphone, speech, localModel, device, recognition, timeout, idle

    var message: String {
        switch self {
        case .microphone: "Allow Microphone access for Vesper in Privacy & Security."
        case .speech: "Allow Speech Recognition for Vesper in Privacy & Security."
        case .localModel: "Wake word needs on-device English. Use Control Option Space to talk."
        case .device: "I couldn’t start the microphone. Check your input device."
        case .recognition: "I couldn’t transcribe that. Try again."
        case .timeout: "I didn’t catch a question."
        case .idle: "Nothing for me for a minute, so I’m asleep. Say “Vesper” to wake me."
        }
    }
}

@MainActor
final class AppleSpeech {
    private var task: SFSpeechRecognitionTask?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognizer: SFSpeechRecognizer?
    private var generation = 0
    private var firstFrame: TimeInterval?
    private(set) var wakeTime: TimeInterval?

    var active: Bool { task != nil }

    static func authorize() async throws {
        var status = SFSpeechRecognizer.authorizationStatus()
        if status == .notDetermined {
            status = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { @Sendable result in
                    continuation.resume(returning: result)
                }
            }
        }
        guard status == .authorized else { throw VoiceIssue.speech }
    }

    func start(wake: Bool, projects: [String] = [],
               report: @escaping @MainActor (Transcript?) -> Void) throws {
        stop()
        let locales = wake ? ["en-US", "en-IN"] : ["en-IN"]
        let choices = locales.compactMap { SFSpeechRecognizer(locale: Locale(identifier: $0)) }
        guard let recognizer = choices.first(where: {
            $0.isAvailable && (!wake || $0.supportsOnDeviceRecognition)
        }) else {
            Log.note("no recognizer: " + choices.map { "\($0.locale.identifier) available=\($0.isAvailable) onDevice=\($0.supportsOnDeviceRecognition)" }.joined(separator: ", "))
            throw wake ? VoiceIssue.localModel : VoiceIssue.recognition
        }
        Log.note("speech start wake=\(wake) locale=\(recognizer.locale.identifier) onDevice=\(recognizer.supportsOnDeviceRecognition)")

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = wake || recognizer.supportsOnDeviceRecognition
        request.shouldReportPartialResults = true
        request.taskHint = wake ? .search : .dictation
        request.contextualStrings = wake ? WakeWord.names : ["Vesper"] + projects.prefix(99)
        self.recognizer = recognizer
        self.request = request
        let token = generation
        task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            let update = result.map { Transcript(text: $0.bestTranscription.formattedString, final: $0.isFinal) }
            let offset = wake ? result?.bestTranscription.segments.last(where: {
                WakeWord.matches($0.substring)
            })?.timestamp : nil
            let failed = error != nil
            if let error { Log.note("speech error: \(error.localizedDescription) \((error as NSError).domain) \((error as NSError).code)") }
            Task { @MainActor in
                guard let self, self.generation == token else { return }
                if let offset, let start = self.firstFrame { self.wakeTime = start + offset }
                if let update { report(update) }
                if failed, self.generation == token { report(nil) }
            }
        }
    }

    func append(_ frame: AudioFrame) {
        guard let request, let buffer = frame.buffer() else { return }
        if firstFrame == nil { firstFrame = frame.time }
        request.append(buffer)
    }

    func finish() {
        request?.endAudio()
        request = nil
    }

    func stop() {
        generation &+= 1
        finish()
        task?.cancel()
        task = nil
        recognizer = nil
        firstFrame = nil
        wakeTime = nil
    }
}
