import AVFoundation
import Speech

/// Always-on, on-device wake word listener built on macOS 26's SpeechAnalyzer.
///
/// SFSpeechRecognizer needs the Dictation "Assistant" asset for on-device work and
/// fails every few seconds without it. SpeechAnalyzer uses its own system model
/// (downloaded through AssetInventory if missing) and has no one-minute limit.
@MainActor
final class WakeListener {
    static let locale = Locale(identifier: "en-IN")

    private var analyzer: SpeechAnalyzer?
    private var feed: AsyncStream<AnalyzerInput>.Continuation?
    private var reader: Task<Void, Never>?
    private var generation = 0
    private var firstFrame: TimeInterval?
    private(set) var wakeTime: TimeInterval?
    /// Where the last spoken name ends: the request starts after it.
    private(set) var wakeEnd: TimeInterval?
    /// When the audio behind the latest result began (host-time seconds).
    private(set) var heardTime: TimeInterval?

    var active: Bool { feed != nil }

    /// Reports each partial or final transcript, then `nil` once if the listener fails.
    func start(report: @escaping @MainActor (Transcript?) -> Void) {
        stop()
        let token = generation
        let transcriber = SpeechTranscriber(locale: Self.locale, transcriptionOptions: [],
                                            reportingOptions: [.volatileResults],
                                            attributeOptions: [.audioTimeRange])
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let (stream, feed) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingNewest(800)) // 10 ms frames: 8 s
        self.analyzer = analyzer
        self.feed = feed
        reader = Task { [weak self] in
            do {
                if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                    Log.note("wake: preparing speech model")
                    try await request.downloadAndInstall()
                }
                let context = AnalysisContext()
                context.contextualStrings[.general] = WakeWord.names
                try await analyzer.setContext(context)
                try await analyzer.start(inputSequence: stream)
                Log.note("wake: listening (\(Self.locale.identifier))")
                for try await result in transcriber.results {
                    guard let self, generation == token else { return }
                    if let firstFrame {
                        heardTime = firstFrame + result.range.start.seconds
                        if let name = Self.wakeRange(in: result.text) {
                            wakeTime = firstFrame + name.start
                            wakeEnd = firstFrame + name.end
                        }
                    }
                    report(Transcript(text: String(result.text.characters), final: result.isFinal))
                }
                guard let self, generation == token else { return }
                Log.note("wake: results ended")
                report(nil)
            } catch {
                guard let self, generation == token, !Task.isCancelled else { return }
                Log.note("wake: failed \(error)")
                report(nil)
            }
        }
    }

    func append(_ frame: AudioFrame) {
        guard let feed, let buffer = frame.buffer() else { return }
        if firstFrame == nil { firstFrame = frame.time }
        feed.yield(AnalyzerInput(buffer: buffer))
    }

    func stop() {
        generation &+= 1
        feed?.finish()
        feed = nil
        reader?.cancel()
        reader = nil
        if let analyzer { Task { await analyzer.cancelAndFinishNow() } }
        analyzer = nil
        firstFrame = nil
        wakeTime = nil
        wakeEnd = nil
        heardTime = nil
    }

    /// Seconds from the first fed frame to the start and end of the last spoken wake word.
    private static func wakeRange(in text: AttributedString) -> (start: TimeInterval, end: TimeInterval)? {
        var found: (start: TimeInterval, end: TimeInterval)?
        for run in text.runs {
            guard let range = run.audioTimeRange,
                  WakeWord.matches(String(text[run.range].characters)) else { continue }
            found = (range.start.seconds, range.end.seconds)
        }
        return found
    }
}
