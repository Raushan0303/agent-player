import AVFoundation
import Foundation

struct PreRoll {
    /// Long enough for a whole sentence that ends with the name ("what's left, Vesper?").
    static let seconds: TimeInterval = 8
    private var frames: [AudioFrame] = []
    private(set) var duration: TimeInterval = 0

    mutating func append(_ frame: AudioFrame) {
        if let last = frames.last, frame.time - last.time > last.duration + 0.3 { self = PreRoll() }
        frames.append(frame)
        duration += frame.duration
        while duration > Self.seconds + 0.001, let oldest = frames.first {
            duration -= oldest.duration
            frames.removeFirst()
        }
    }

    func audio(since start: TimeInterval? = nil) -> [AudioFrame] {
        guard let start else { return frames }
        return frames.filter { $0.time + $0.duration > start }
    }
}

enum Summon {
    /// `bargeIn`: the user started talking over Vesper at this host time.
    case manual, push(TimeInterval), wake(TimeInterval?), interruption, followUp, bargeIn(TimeInterval)

    var isPush: Bool { if case .push = self { true } else { false } }
}

@MainActor
final class VoiceInput {
    /// `Vesper --turn`: the microphone never opens.
    static var off = false
    var onSummon: (Summon) -> Void = { _ in }
    var onTranscript: (Transcript) -> Void = { _ in }
    /// True when an early reply already made a finished plan for these words (Assistant).
    var planReady: (String) -> Bool = { _ in false }
    /// They paused mid-utterance (Silero, 0.2 s) on these words: time to plan them early.
    var onPause: (String) -> Void = { _ in }
    /// Seconds of quiet (Silero) when the last turn was let go: how long the end of the turn took.
    private var quietAtEnd: Double?
    /// Read once per turn, so a turn that ended another way never shows an older one's value.
    func takeQuietAtEnd() -> Double? {
        defer { quietAtEnd = nil }
        return quietAtEnd
    }
    var onError: (VoiceIssue) -> Void = { _ in }
    var onNotice: (String) -> Void = { _ in }
    var onLevel: (Float) -> Void = { _ in }
    /// The Mac's own recognizer, for a few seconds after the name: "calculator kholo" is
    /// heard here before Deepgram's socket has even opened.
    var onLocalWords: (String) -> Void = { _ in }

    private let mic = Microphone()
    private let apple = AppleSpeech() // Dictation fallback when there is no Deepgram key.
    private let wake = WakeListener()
    private var deepgram: DeepgramSTT?
    private var setup: Task<Void, Never>?
    private var timer: Task<Void, Never>?
    private var endpoint: Task<Void, Never>?
    /// Watches the words so far for a pause: starts the early plan, and ends the turn once that
    /// plan is finished (see `watchPause`).
    private var pauseWatch: Task<Void, Never>?
    private var turnStart: TimeInterval?
    private var recent = PreRoll()
    private var pending: [AudioFrame] = []
    private var stripWake = false
    private var speaking: String?
    private var stopOnly = false
    private var followUp = false
    private var wakeEnabled = false
    private var armedAt: TimeInterval = 0
    private(set) var lastSpeech: TimeInterval = 0
    private var lastText = ""
    private var ending = false
    private var pushToTalk = false
    private var holdingAudio = false
    // A conversation: one stream stays open and every pause is a turn (see listen).
    private(set) var conversing = false
    private var muted: String?
    private var deafUntil: TimeInterval = 0
    /// What Vesper last said. The speakers reach the mic, so it can come back glued to the start of their next words.
    private var echo: (text: String, until: TimeInterval)?
    private var consumed = ""
    /// The user talked over Vesper from this host time; a stream still opening drops what came before.
    private var ignoreBefore: TimeInterval?
    private var lastRaw = ""
    private var lastNamed = false
    /// Words Deepgram already closed while Silero still heard the user: the next words join them.
    private var held: (text: String, named: Bool, measured: String, start: TimeInterval)?
    /// The longest silence a turn waits when Smart Turn hears it unfinished (Pipecat waits up to 3 s;
    /// the user chose 0.4 s, knowing a longer breath mid-sentence can split a command).
    nonisolated static let endQuiet = 0.4
    /// Pipecat's VAD stop_secs: at this much silence Smart Turn judges the turn, and a finished plan
    /// (the early reply) ends it.
    nonisolated static let stopQuiet = 0.2
    /// Smart Turn's verdict for the current silence (keyed by Silero's last speech), so it runs once a pause.
    private var verdict: (speech: Double, probability: Double?)?
    /// When Deepgram was asked to Finalize the words so far: their final comes back in ~0.3 s.
    private var finalizing: TimeInterval?
    /// Silero's last speech whose pause already asked Deepgram to Finalize: once a pause.
    private var finalizedFor: Double = 0
    /// Voice before this host time is Vesper's own reply coming back, not a turn to end.
    private var listeningFrom: TimeInterval = 0
    private var idle: Task<Void, Never>?
    /// An open Deepgram socket waiting for the next turn (see `keepWarm`).
    private var spare: DeepgramSTT?
    private var warmKey: String?
    private var warmProjects: [String] = []
    private var warmRetry: Task<Void, Never>?
    private var warmFailures = 0
    private var localUntil: TimeInterval = 0
    private var localStop: Task<Void, Never>?
    /// How long the on-device listener keeps hearing after the name, beside Deepgram.
    static let localSeconds: TimeInterval = 4
    /// A conversation with no request for this long goes back to sleep. Room noise no longer
    /// keeps it open: only words that were meant for Vesper count.
    static let idleSeconds: Double = 60
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    /// Host time, the clock of `AudioFrame.time`.
    private var clock: TimeInterval { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }

    /// The user's voice (see VoicePrint): who is talking, not only how loud.
    private var voicePrint = VoicePrint.load()
    /// ⌥⌥ just opened a conversation: its first request is the user's own, so it teaches the print.
    private var openedByKey: TimeInterval?

    // Hands-free words must be meant for Vesper (see Hearing).
    private var hearing = Hearing(voice: VoiceInput.savedVoice)
    private var room = RoomLevel()
    /// Until when words without the name count (host time): Vesper woke, spoke or acted.
    private var openUntil: TimeInterval = 0
    /// When the words now arriving began (host time).
    private var utteranceStart: TimeInterval?
    private var lastFinal: TimeInterval = 0
    /// One log line per ignored name or follow-up, not one per partial result.
    private var ignoredAt: TimeInterval?
    /// Asked before a quiet conversation goes to sleep: never while Vesper is working or talking.
    var busy: () -> Bool = { false }
    /// `--gate-test`: frames come from a file through `inject`; the microphone never opens.
    static var testAudio = false

    private nonisolated static var savedVoice: Float {
        let stored = UserDefaults.standard.float(forKey: "userVoiceLevel")
        return stored > 0 ? stored : Hearing().voice
    }

    init() {
        mic.onNotice = { [weak self] in self?.onNotice($0) }
        mic.onFailure = { [weak self] in self?.onError(.device) }
        // The speaker model loads, and runs once, off the main thread now, so the first request
        // doesn't wait for it.
        if SmartTurn.shared.available {
            Task.detached(priority: .utility) { SmartTurn.shared.warm() }
        }
        if VoiceLock.mode != .off {
            Task.detached(priority: .utility) {
                let started = Date()
                _ = SpeakerModel.shared.embedding([Float](repeating: 0.001, count: SpeakerModel.shortest))
                Log.note("voice print: model ready in \(Int(Date().timeIntervalSince(started) * 1000)) ms")
            }
        }
    }

    private func reset(keepingLocal: Bool = false) {
        setup?.cancel()
        timer?.cancel()
        endpoint?.cancel()
        pauseWatch?.cancel()
        finalizing = nil
        finalizedFor = 0
        listeningFrom = 0
        localStop?.cancel()
        localUntil = 0
        if !keepingLocal { wake.stop() }
        apple.stop()
        deepgram?.stop()
        deepgram = nil
        turnStart = nil
        speaking = nil
        stopOnly = false
        followUp = false
        wakeEnabled = false
        pending.removeAll()
        stripWake = false
        lastText = ""
        lastSpeech = 0
        held = nil
        ending = false
        pushToTalk = false
        holdingAudio = false
        conversing = false
        muted = nil
        deafUntil = 0
        consumed = ""
        lastRaw = ""
        utteranceStart = nil
        idle?.cancel()
        onLevel(0)
    }

    /// Vesper is waiting for an answer: words without the name count for a few seconds more.
    func expect(for seconds: TimeInterval = Hearing.window) {
        openUntil = max(openUntil, clock + seconds)
        if conversing { restartIdle(after: Self.idleSeconds) }
    }

    /// The user's own turn (the name or push-to-talk) teaches how loud they usually are.
    private func learnVoice(_ level: Float) {
        hearing.learn(level)
        // A test recording must not teach the real app how loud the user is.
        if !Self.testAudio { UserDefaults.standard.set(hearing.voice, forKey: "userVoiceLevel") }
    }

    /// Loud enough, against this room and this user, for words that may be meant for Vesper.
    private func clear(since start: TimeInterval, until end: TimeInterval? = nil, named: Bool) -> (ok: Bool, level: Float) {
        var frames = recent.audio(since: start)
        if let end { frames = frames.filter { $0.time <= end } }
        let level = Hearing.level(frames)
        return (level >= hearing.needed(floor: room.floor, named: named), level)
    }

    private func logIgnored(_ what: String, level: Float, named: Bool, at time: TimeInterval?) {
        guard time == nil || time != ignoredAt else { return }
        ignoredAt = time
        Log.note("\(what): ignored, too quiet for this room (\(Hearing.dB(level)) dBFS, room \(Hearing.dB(room.floor)), needed \(Hearing.dB(hearing.needed(floor: room.floor, named: named))))")
    }

    /// `--gate-test` feeds a recording here instead of the microphone.
    func inject(_ frame: AudioFrame) {
        VoiceActivity.shared.hear(frame)
        receive(frame)
    }

    func stop() {
        reset()
        mic.stop()
        recent = PreRoll()
    }

    /// M twice: the mic is off. No wake word, no conversation, no talking over a reply; only
    /// holding the talk key opens it until it's turned on again.
    private(set) var micOff = false
    private var muting: Task<Void, Never>?

    /// What they already said is still heard: Deepgram is asked for its last words and given
    /// 1.2 s, then the mic stops. `done` runs once nothing more can come.
    func turnMicOff(_ done: @escaping @MainActor () -> Void) {
        guard !micOff else { return }
        micOff = true
        guard conversing, muted == nil, deepgram != nil || apple.active else {
            reset()
            mic.stop()
            done()
            return
        }
        ending = true // no new audio goes out
        deepgram?.finalize()
        if apple.active { apple.finish() }
        muting = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(1200)) } catch { return }
            guard let self, micOff else { return }
            // A sentence already over, still waiting on Silero's silence, goes on now.
            if held != nil { emitHeld(waited: 0) }
            // Deepgram's final didn't come: the words so far are the turn.
            else if conversing, firstText(lastText) != nil {
                let said = lastText
                lastText = ""
                onTranscript(Transcript(text: said, final: true, named: lastNamed))
            }
            reset()
            mic.stop()
            done()
        }
    }

    func turnMicOn() {
        muting?.cancel()
        micOff = false
    }

    /// Keeps one Deepgram socket open for as long as Vesper runs, so a turn never waits for the
    /// connection. Idle, it carries no audio, only KeepAlive. New words for Deepgram (projects,
    /// apps) reach the next spare.
    func keepWarm(credential: Task<String?, Never>, projects: [String]) {
        guard !Self.off else { return }
        warmProjects = projects
        Task { [weak self] in
            guard let key = await credential.value, let self else { return }
            warmKey = key
            if spare == nil { openSpare() }
        }
    }

    func closeSpare() {
        warmKey = nil
        warmRetry?.cancel()
        spare?.stop()
        spare = nil
    }

    private func openSpare() {
        guard let key = warmKey, spare == nil else { return }
        warmRetry?.cancel()
        let fresh = DeepgramSTT(key: key, projects: warmProjects)
        fresh.onDead = { [weak self, weak fresh] in
            guard let self, let fresh, spare === fresh else { return }
            spare = nil
            // Offline or refused: back off instead of hammering Deepgram.
            warmFailures += 1
            let wait = min(60.0, 2.0 * Double(warmFailures))
            Log.note("deepgram: spare connection closed, reopening in \(Int(wait)) s")
            warmRetry = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(wait)) } catch { return }
                self?.openSpare()
            }
        }
        spare = fresh
    }

    /// The waiting socket for this turn, and a new one opening behind it for the next.
    private func takeSpare() -> DeepgramSTT? {
        guard let ready = spare, ready.alive else { return nil }
        spare = nil
        warmFailures = 0
        openSpare()
        return ready
    }

    private func startMic() throws {
        guard !Self.testAudio, !micOff || pushToTalk else { return }
        try mic.start { [weak self] frame in self?.receive(frame) }
    }

    func monitor(wake: Bool, speaking text: String? = nil, followUp: Bool = false, stopOnly: Bool = false) {
        guard !Self.off else { return }
        Log.note("monitor wake=\(wake) speaking=\(text != nil) followUp=\(followUp)\(micOff ? " (mic off)" : "")")
        reset()
        guard !micOff else { mic.stop(); return }
        wakeEnabled = wake
        let authorized = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized
        speaking = authorized ? text : nil
        self.stopOnly = authorized && stopOnly
        self.followUp = authorized && followUp
        // The speakers' last syllable and room echo arrive after playback ends; don't count them.
        armedAt = AVAudioTime.seconds(forHostTime: mach_absolute_time()) + 0.45
        guard wake || speaking != nil || self.followUp || self.stopOnly else { mic.stop(); return }
        setup = Task { [weak self] in
            guard let self else { return }
            do {
                try await Microphone.authorize()
                try Task.checkCancellation()
                if speaking != nil || self.followUp || self.stopOnly { try startMic() }
                try await AppleSpeech.authorize()
                try Task.checkCancellation()
                try armWake()
            } catch {
                guard !Task.isCancelled else { return }
                if speaking == nil && !self.followUp { mic.stop() }
                let issue = error as? VoiceIssue ?? .device
                Log.note("monitor failed: \(issue) \(error)")
                onNotice(issue.message)
                if issue == .device || issue == .localModel { rearm(after: 30) }
            }
        }
    }

    /// The on-device listener serves three jobs: the name, a follow-up right after a
    /// reply (actual words, not just sound, so room noise can't open a turn), and "stop".
    private func armWake() throws {
        wake.start { [weak self] result in
            guard let self else { return }
            guard let result else {
                wake.stop()
                rearm(after: 2)
                return
            }
            if localUntil > now {
                let words = Self.afterName(result.text)
                if !words.isEmpty { onLocalWords(words) }
                return
            }
            if stopOnly, VoiceCommand.isHalt(result.text) {
                onSummon(.interruption)
            } else if wakeEnabled, WakeWord.matches(result.text) {
                // A name out of a TV, a song or across the room ("whisper" is an English word)
                // doesn't wake Vesper: it has to be said at the Mac, clearly above the room.
                let from = (wake.wakeTime ?? clock - 1.5) - 0.1
                let heard = clear(since: from, until: wake.wakeEnd.map { $0 + 0.1 }, named: true)
                guard heard.ok else {
                    logIgnored("wake word", level: heard.level, named: true, at: wake.wakeTime)
                    return
                }
                learnVoice(heard.level)
                // How far behind the Mac's recognizer runs: the name ended this long ago.
                let lag = wake.wakeEnd.map { String(format: " %.1f s after the name", AVAudioTime.seconds(forHostTime: mach_absolute_time()) - $0) } ?? ""
                Log.note("wake word matched\(lag)")
                onSummon(.wake(wake.wakeTime))
                // The request may already be in this result: "Vesper calculator kholo".
                let words = Self.afterName(result.text)
                if localUntil > now, !words.isEmpty { onLocalWords(words) }
            } else if followUp, firstText(result.text) != nil, (wake.heardTime ?? .infinity) >= armedAt {
                // The few seconds after a reply listen without the name, but only to a voice at the Mac.
                let heard = clear(since: (wake.heardTime ?? clock - 1.5) - 0.1, named: false)
                guard heard.ok else {
                    logIgnored("follow-up", level: heard.level, named: false, at: wake.heardTime)
                    return
                }
                Log.note("follow-up words")
                onSummon(.followUp)
            } else if let speaking, Self.isInterruption(result.text, during: speaking) {
                onSummon(.interruption)
            }
        }
        do { try startMic() } catch {
            wake.stop()
            throw error
        }
        rearm(after: 900) // A fresh analyzer now and then keeps memory flat.
    }

    // Without VoiceProcessingIO the laptop speakers are audible to the mic, and the
    // reply's own words come back ("7" is heard as "seven"). Only a clear stop word
    // that isn't in the reply cuts Vesper off; "Vesper, …" starts a new turn anyway.
    nonisolated static let stopWords: Set<String> = [
        "stop", "wait", "ruko", "ruk", "bas", "enough", "chup", "pause", "cancel", "quiet", "hold", "skip", "रुको", "रुक", "बस", "चुप", "स्टॉप"
    ]

    /// What follows the first name: "Vesper, Vesper calculator kholo" → "calculator kholo".
    nonisolated static func afterName(_ text: String) -> String {
        WakeWord.removingName(WakeWord.removingInvocation(text))
    }

    /// The reply's own words come back in either script: Vesper says "bas review baaki hai" and
    /// the mic hears "बस review बाकी है". That "बस" is her echo, not the user saying stop.
    nonisolated static func isInterruption(_ heard: String, during reply: String) -> Bool {
        let spoken = reply.split(whereSeparator: \.isWhitespace).map(Echo.key).filter { !$0.isEmpty }
        return heard.lowercased().split { !$0.isLetter }.map(String.init)
            .contains { word in stopWords.contains(word) && !spoken.contains { Echo.same($0, word) } }
    }

    private func rearm(after seconds: Double) {
        timer?.cancel()
        timer = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, wakeEnabled || followUp || speaking != nil || stopOnly else { return }
            do { try armWake() } catch {
                Log.note("rearm failed: \(error)")
                if speaking == nil && !followUp { mic.stop() }
                rearm(after: 30)
            }
        }
    }

    /// Opens a turn. With `continuous` it is a conversation instead: the stream stays
    /// open, every pause hands over what was said, and it runs until reset or a minute
    /// passes with nothing meant for Vesper. Without the name, words count only for a few
    /// seconds after Vesper woke, spoke or acted, and only when clear (see Hearing).
    func listen(_ source: Summon, credential: Task<String?, Never>, projects: [String], continuous: Bool = false, resuming: Bool = false) {
        guard !Self.off else { return }
        if micOff, !source.isPush {
            Log.note("listen: the mic is off")
            return
        }
        Log.note("listen \(source)\(continuous ? " (conversation)" : "")")
        let saved = recent
        let heard = wake.heardTime
        let nameEnd = wake.wakeEnd
        // After the name the on-device listener stays on for a few seconds beside Deepgram.
        let keepLocal = if case .wake = source { wake.active } else { false }
        reset(keepingLocal: keepLocal)
        if keepLocal {
            localUntil = now + Self.localSeconds
            localStop = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(Self.localSeconds)) } catch { return }
                guard let self, localUntil > 0 else { return }
                localUntil = 0
                wake.stop()
            }
        }
        conversing = continuous
        let start = mic.beginTurn()
        switch source {
        case .manual:
            turnStart = start
            if continuous { openedByKey = clock }
        case .push(let press):
            pushToTalk = true
            holdingAudio = true
            // Open the socket immediately but keep a tap's PCM local.
            timer = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(max(0, press + 0.25 - ProcessInfo.processInfo.systemUptime))) }
                catch { return }
                self?.commitHold()
            }
            turnStart = press - 0.3
            pending = saved.audio(since: turnStart)
        case .wake(let time):
            stripWake = true
            // Deepgram works through replayed audio at about real-time speed: 6 s replayed
            // from before the name made every answer 4 s late. Only what follows the name goes.
            let from = nameEnd ?? time.map { $0 + 0.45 } ?? start - 1
            pending = saved.audio(since: from - 0.05)
        case .interruption:
            pending = saved.audio(since: start - 0.95)
        case .followUp:
            // The local recognizer reports words ~1 s after they start; replay from there.
            pending = saved.audio(since: (heard ?? start - 1.5) - 0.2)
        case .bargeIn(let onset):
            // From just before their first word; the reply's sound before it is cut off by time.
            pending = saved.audio(since: onset - 0.3)
        }
        if continuous { stripWake = true } // The name can come anywhere; it is dropped from the words.
        let replay = pending.reduce(0) { $0 + $1.duration }
        Log.note(String(format: "listen: replaying %.1f s%@", replay, keepLocal ? ", Mac listener on" : ""))
        // Consume already delivered audio once, then queue live frames during setup.
        if turnStart == nil { turnStart = start - 2 }
        setup = Task { [weak self] in
            guard let self else { return }
            do {
                try await Microphone.authorize()
                try Task.checkCancellation()
                try startMic()
                let key = await credential.value
                try Task.checkCancellation()
                if let key {
                    if warmKey == nil { warmKey = key }
                    warmProjects = projects
                    let warm = takeSpare()
                    let stream = warm ?? DeepgramSTT(key: key, projects: projects)
                    if warm == nil { openSpare() }
                    Log.note("deepgram: \(warm != nil ? "connection already open" : "opening a connection")")
                    stream.activate(stripWake: stripWake, continuous: conversing, pushToTalk: pushToTalk) { [weak self] in
                        self?.result($0)
                    }
                    deepgram = stream
                    if let ignoreBefore {
                        stream.ignore(before: ignoreBefore)
                        self.ignoreBefore = nil
                    }
                } else {
                    conversing = false // Apple dictation hears one turn at a time.
                    if !UserDefaults.standard.bool(forKey: "didShowAppleHint") {
                        UserDefaults.standard.set(true, forKey: "didShowAppleHint")
                        onNotice("Using Apple Speech. Add DEEPGRAM_API_KEY to agent-player/.env for Hinglish.")
                    }
                    try await AppleSpeech.authorize()
                    try Task.checkCancellation()
                    try startDictation(projects)
                }
                if !holdingAudio { drainPending() }
                if pushToTalk {
                    if ending { finalizePush() }
                    return
                }
                if conversing {
                    restartIdle(after: resuming ? Self.idleSeconds : 30) // Woken by mistake: nothing is said, it goes back to sleep.
                    return
                }
                // A follow-up that was only noise ends quietly; a real question gets 45 s.
                let quiet: Double = if case .wake = source { 8 } else if case .manual = source { 8 } else { 5 }
                timer = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(quiet)) } catch { return }
                    guard let self else { return }
                    if lastText.isEmpty {
                        Log.note("turn: no words after \(quiet) s")
                        onError(.timeout)
                        return
                    }
                    do { try await Task.sleep(for: .seconds(45 - quiet)) } catch { return }
                    onError(.timeout)
                }
            } catch {
                Log.note("listen setup failed: \(error)")
                if !Task.isCancelled { onError(error as? VoiceIssue ?? .device) }
            }
        }
    }

    private func drainPending() {
        guard deepgram != nil || apple.active else { return }
        for frame in pending { forward(frame) }
        pending.removeAll()
    }

    private func commitHold() {
        guard holdingAudio else { return }
        holdingAudio = false
        drainPending()
    }

    func releasePush() {
        guard pushToTalk, !ending else { return }
        ending = true
        commitHold()
        finalizePush()
        endpoint = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(1200)) } catch { return }
            self?.finishPush()
        }
    }

    private func finalizePush() {
        deepgram?.finalize()
        if apple.active { apple.finish() }
    }

    private func finishPush() {
        guard pushToTalk else { return }
        let words = lastText
        if let turnStart, firstText(words) != nil {
            learnVoice(Hearing.level(recent.audio(since: turnStart)))
            // Holding the key is the user's own word: it teaches whose voice they have.
            let samples = Self.samples(recent.audio(since: turnStart))
            Task { [weak self] in
                guard let embedding = await Task.detached(operation: { SpeakerModel.shared.embedding(samples) }).value,
                      let self, (voicePrint.score(embedding) ?? 1) >= VoiceLock.teachFloor else { return }
                learnPrint(embedding)
            }
        }
        reset()
        onTranscript(Transcript(text: words, final: true, named: true))
    }

    func discardPush() {
        if pushToTalk { reset() }
    }

    private func startDictation(_ projects: [String]) throws {
        try apple.start(wake: false, projects: projects) { [weak self] update in
            guard let self else { return }
            guard stripWake, let update else { result(update); return }
            let text = WakeWord.removingInvocation(update.text)
            if !text.isEmpty {
                result(Transcript(text: text, final: update.final))
            } else if update.final {
                stripWake = false
                do { try startDictation(projects) } catch { onError(.recognition) }
            }
        }
    }

    private func receive(_ frame: AudioFrame) {
        recent.append(frame)
        // The room's own level, without Vesper's voice coming back from the speakers.
        if muted == nil, speaking == nil { room.add(frame) }
        if localUntil > 0, turnStart != nil, wake.active { wake.append(frame) }
        if let turnStart {
            guard frame.time >= turnStart, !ending else { return }
            onLevel(min(1, frame.rms * 18))
            if frame.rms > 0.012 { lastSpeech = now }
            if holdingAudio || (deepgram == nil && !apple.active) {
                if pending.count < 3000 { pending.append(frame) }
            } else { forward(frame) }
            if conversing { checkPause() }
            return
        }
        // Talking over Vesper is heard by BargeIn, which knows what she is playing.
        if wake.active { wake.append(frame) }
    }

    private func forward(_ frame: AudioFrame) {
        if let deepgram { deepgram.append(frame.data, at: frame.time) }
        else { apple.append(frame) }
    }

    private func result(_ update: Transcript?) {
        guard turnStart != nil else { return }
        if pushToTalk {
            guard let update else {
                if ending { finishPush() } else { onError(.recognition) }
                return
            }
            if let text = firstText(update.text) { lastText = text }
            if ending && update.final { finishPush() }
            else { onTranscript(Transcript(text: lastText, final: false, named: true)) }
            return
        }
        if conversing { heard(update); return }
        guard let update else {
            if ending, !lastText.isEmpty { onTranscript(Transcript(text: lastText, final: true)) }
            else { onError(.recognition) }
            return
        }
        guard let text = firstText(update.text) else {
            if update.final { onError(.timeout) }
            return
        }
        let changed = text != lastText
        lastText = text
        onTranscript(update)
        guard !update.final, !ending else { return }
        if deepgram != nil {
            // Fallback for rooms where Deepgram never hears a pause: same words for 3 s ends the turn.
            guard changed else { return }
            endpoint?.cancel()
            endpoint = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard let self, turnStart != nil, !ending else { return }
                Log.note("turn closed: no new words for 3 s")
                ending = true
                onTranscript(Transcript(text: lastText, final: true))
            }
            return
        }
        endpoint?.cancel()
        endpoint = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(1150))
                guard let self else { return }
                while now - lastSpeech < 0.85 { try await Task.sleep(for: .milliseconds(150)) }
                ending = true
                apple.finish()
                try await Task.sleep(for: .seconds(2))
                onTranscript(Transcript(text: lastText, final: true))
            } catch { return }
        }
    }

    // MARK: Conversation

    /// Only a stop word counts until `unmute()`.
    var isMuted: Bool { muted != nil }

    /// Vesper is about to talk. The speakers reach the mic, so until `unmute()` only a
    /// stop word that isn't in the reply counts.
    func mute(during reply: String) {
        guard !Self.off else { return }
        guard conversing else { return }
        muted = reply
        held = nil
        endpoint?.cancel()
        pauseWatch?.cancel()
        lastText = ""
        deepgram?.flush()
    }

    /// The user started talking over Vesper's reply (barge-in): hear them now, with no deaf spell.
    /// Words Deepgram timed before `onset` are her reply coming back through the mic and are
    /// dropped; a few of hers that overlap their first word are cut off by `Echo.strip`.
    func hearOver(_ reply: String, since onset: TimeInterval) {
        guard !Self.off, conversing else { return }
        muted = nil
        echo = (reply, now + 30)
        deafUntil = 0
        listeningFrom = onset - 0.15
        lastText = ""
        consumed = ""
        held = nil
        utteranceStart = onset
        endpoint?.cancel()
        pauseWatch?.cancel()
        if let deepgram { deepgram.ignore(before: onset - 0.15) } else { ignoreBefore = onset - 0.15 }
        expect() // Talking over a reply is talking to Vesper.
    }

    func unmute() {
        guard !Self.off else { return }
        guard conversing, muted != nil else { return }
        echo = (muted ?? "", now + 30)
        muted = nil
        listeningFrom = clock
        // The reply's last words are still on their way back from Deepgram.
        deafUntil = now + 1.2
        lastText = ""
        consumed = ""
        deepgram?.flush()
    }

    private func restartIdle(after seconds: Double) {
        idle?.cancel()
        idle = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, conversing else { return }
            // Never asleep in the middle of a reply, a job or a send.
            if muted != nil || busy() { restartIdle(after: seconds); return }
            Log.note("conversation: quiet for \(Int(seconds)) s")
            onError(seconds < 60 ? .timeout : .idle)
        }
    }

    /// Deepgram heard a pause (500 ms). The turn ends once Silero has heard no voice for `endQuiet`;
    /// if they talk on, their next words join these. Pipecat ends a turn on its VAD, not on the
    /// transcriber's silence timer: a breath in the middle of a sentence is not the end of it.
    /// A stop word never waits.
    private func settle() {
        guard let turn = held else { return }
        let vad = VoiceActivity.shared
        guard vad.available, !VoiceCommand.isHalt(turn.text) else { emitHeld(waited: 0); return }
        let since = clock
        endpoint?.cancel()
        // Deepgram's words are in before the turn is over: the early plan can start on them now.
        if turnEnds(turn.text, since: turn.start) == nil { onPause(turn.text) }
        endpoint = Task { [weak self] in
            while true {
                guard let self, conversing, held != nil else { return }
                let waited = clock - since
                if let reason = turnEnds(turn.text, since: turn.start) {
                    emitHeld(waited: waited, reason: reason)
                    return
                }
                // Room noise Silero takes for a voice: a finished plan holds it 0.6 s at most, else 3.
                if waited > (planReady(turn.text) ? 0.6 : 3) {
                    emitHeld(waited: waited, reason: "noise, no silence")
                    return
                }
                do { try await Task.sleep(for: .milliseconds(30)) } catch { return }
            }
        }
    }

    /// The words so far, while Deepgram hasn't closed the sentence. A 0.2 s pause (Silero) asks for
    /// the early plan. Once that plan is finished for exactly these words, 0.3 s of quiet ends the turn
    /// without the ~0.5 s Deepgram takes to close it; its final words are skipped as `consumed`,
    /// as on the 2.5 s path. New words, a final or a reply cancel the watch.
    private func watchPause(_ words: String, measured: String) {
        pauseWatch?.cancel()
        let vad = VoiceActivity.shared
        guard conversing, vad.available, !VoiceCommand.isHalt(words) else { return }
        let since = clock
        pauseWatch = Task { [weak self] in
            var asked = false
            while true {
                do { try await Task.sleep(for: .milliseconds(30)) } catch { return }
                guard let self, conversing, muted == nil, held == nil, lastText == words,
                      clock - since < 4 else { return }
                let quiet = clock - vad.lastSpeech
                if !asked, quiet >= Self.stopQuiet {
                    asked = true
                    onPause(words)
                }
                let began = utteranceStart ?? clock - 3
                // Over, and the words already planned: they go now, Deepgram's final is skipped.
                // Over otherwise: checkPause told Deepgram to Finalize, and its final ends the turn
                // (settle); if that takes over 0.6 s the words so far go instead.
                guard let reason = turnEnds(words, since: began) else { continue }
                let late = finalizedFor == vad.lastSpeech && finalizing.map { clock - $0 > 0.6 } == true
                if reason != "plan ready early" && !late { continue }
                finalizing = nil
                consumed = lastRaw
                lastText = ""
                utteranceStart = nil
                lastFinal = clock
                endpoint?.cancel()
                quietAtEnd = quiet
                expect()
                deliver(words, named: lastNamed, measured: measured, since: began,
                        note: ", \(late ? "Deepgram's final late, the words so far" : reason), before Deepgram closed the sentence")
                return
            }
        }
    }

    /// Pipecat's pause, driven by the sound and not by Deepgram's words, which came up to 1.8 s
    /// after the voice stopped (measured): at 0.2 s of Silero silence Deepgram is told to Finalize
    /// at once, so the words so far are back in ~0.35 s, and Smart Turn hears the turn. Whether the
    /// turn is over stays with `turnEnds` (settle): words said after the pause join these.
    /// Once a pause; nothing while Vesper talks.
    private func checkPause() {
        let vad = VoiceActivity.shared
        let speech = vad.lastSpeech
        guard vad.available, muted == nil, let deepgram, speech > max(finalizedFor, listeningFrom) else { return }
        guard clock - speech >= Self.stopQuiet else { return }
        let words = lastText.isEmpty ? held?.text ?? "" : lastText
        let start = held?.start ?? utteranceStart ?? max(lastFinal, listeningFrom, clock - 8)
        let reason = turnEnds(words, since: start)
        finalizedFor = speech
        finalizing = clock
        deepgram.endSentence()
        Log.note(String(format: "pause: %.2f s of silence, Deepgram told to finalize, %@", clock - speech, reason ?? "the turn may go on"))
    }

    /// Whether the turn is over, and why; nil while it may go on. Pipecat's rule: at 0.2 s of
    /// silence Smart Turn hears the utterance and ends a finished turn; an unfinished one waits for
    /// more words, up to `endQuiet` of silence. A plan the early reply already finished for exactly
    /// these words ends it at 0.2 s too.
    private func turnEnds(_ words: String, since start: TimeInterval) -> String? {
        let vad = VoiceActivity.shared
        let quiet = clock - vad.lastSpeech
        if VoiceCommand.isHalt(words) { return "a stop word" }
        if quiet >= Self.endQuiet { return String(format: "%.1f s of silence", Self.endQuiet) }
        guard quiet >= Self.stopQuiet else { return nil }
        if planReady(words) { return "plan ready early" }
        if verdict?.speech != vad.lastSpeech {
            let samples = Self.samples(recent.audio(since: max(start - 0.3, clock - 8)))
            let probability = SmartTurn.shared.probability(samples)
            verdict = (vad.lastSpeech, probability)
            if let probability { Log.note(String(format: "smart turn: %.2f, %@", probability, probability >= SmartTurn.finished ? "finished" : "not finished, listening on")) }
        }
        guard let probability = verdict?.probability, probability >= SmartTurn.finished else { return nil }
        return String(format: "smart turn %.2f", probability)
    }

    private func emitHeld(waited: Double, reason: String? = nil) {
        guard let turn = held else { return }
        held = nil
        finalizing = nil
        let vad = VoiceActivity.shared
        quietAtEnd = vad.available && vad.lastSpeech > 0 ? max(0, clock - vad.lastSpeech) : nil
        var longer = waited >= 0.05 ? String(format: ", %.2f s more for Silero's silence", waited) : ""
        if let reason { longer += ", \(reason)" }
        deliver(turn.text, named: turn.named, measured: turn.measured, since: turn.start, note: longer)
    }

    /// A finished request goes on. Only "on" waits to know whose voice it was (VoiceLock) and drops
    /// unnamed words in someone else's voice; "shadow" and named words go on at once, the score
    /// written down after. A stop word never waits. Turns that are surely the user's teach the print.
    private func deliver(_ text: String, named: Bool, measured: String, since start: TimeInterval, note: String = "") {
        let key = openedByKey.map { clock - $0 < 20 } ?? false
        openedByKey = nil
        let send = { [weak self] in
            self?.onTranscript(Transcript(text: text, final: true, named: named))
        }
        let write = { (voice: String) in
            // Only how it ended and how loud, never the words.
            Log.note("heard: a request (\(named ? "named, " : "")\(measured))\(note)")
            HeardLog.note("REQUEST (\(measured)\(voice))\(note): \(text)")
        }
        guard VoiceLock.mode != .off, SpeakerModel.shared.available, !VoiceCommand.isHalt(text) else {
            write("")
            send()
            return
        }
        // Begun over her reply or within a second of it: her own voice can come back as words.
        let nearReply = listeningFrom > 0 && start < listeningFrom + 1 && voicePrint.trusted
        let waits = VoiceLock.mode == .on && !named || nearReply
        if !waits { send() }
        let samples = Self.samples(recent.audio(since: start))
        let level = Hearing.level(recent.audio(since: start))
        Task { [weak self] in
            let embedding = await Task.detached { SpeakerModel.shared.embedding(samples) }.value
            guard let self else { return }
            let score = embedding.flatMap { voicePrint.score($0) }
            let voice = score.map { String(format: ", voice %.2f", $0) }
                ?? (embedding == nil ? ", voice: too short" : ", voice: learning \(voicePrint.samples)/\(VoicePrint.ready)")
            if let embedding {
                // Theirs for sure: the name, or the first words after they pressed ⌥⌥ at the Mac, said
                // close (as loud as they usually are) and not plainly someone else.
                let close = level >= hearing.voice * 0.7
                if named && (score ?? 1) >= VoiceLock.teachFloor
                    || key && close && (score ?? 1) >= VoiceLock.teachFloor
                    || (score ?? 0) >= VoiceLock.sure {
                    learnPrint(embedding)
                }
            }
            if nearReply, let score, score < VoiceLock.echoFloor {
                Log.note("heard: ignored, Vesper's own voice back from the speakers (\(measured), voice \(String(format: "%.2f", score)))")
                HeardLog.note("ignored, her own voice (\(measured)\(voice)): \(text)")
                return
            }
            if VoiceLock.mode == .on && !named, let score, score < VoiceLock.threshold {
                Log.note("heard: ignored, not the user's voice (\(measured), voice \(String(format: "%.2f", score)))")
                HeardLog.note("ignored, not your voice (\(measured)\(voice)): \(text)")
                return
            }
            write(voice)
            if waits { send() }
        }
    }

    /// How much the sound since `start` sounds like the user; nil when it can't say (under 1 s,
    /// the print still learning, no model).
    func voiceScore(since start: TimeInterval) async -> Float? {
        guard SpeakerModel.shared.available, voicePrint.trusted else { return nil }
        let samples = Self.samples(recent.audio(since: start))
        guard samples.count >= SpeakerModel.shortest else { return nil }
        let embedding = await Task.detached { SpeakerModel.shared.embedding(samples) }.value
        return embedding.flatMap { voicePrint.score($0) }
    }

    private func learnPrint(_ embedding: [Float]) {
        voicePrint.learn(embedding)
        // A test recording must not teach the real app whose voice the user has.
        if !Self.testAudio { voicePrint.save() }
        if voicePrint.samples == VoicePrint.ready { Log.note("voice print: learned the user's voice") }
    }

    /// 16-bit frames as samples in [-1, 1].
    private static func samples(_ frames: [AudioFrame]) -> [Float] {
        var out: [Float] = []
        out.reserveCapacity(frames.reduce(0) { $0 + $1.data.count / 2 })
        for frame in frames {
            frame.data.withUnsafeBytes { out += $0.bindMemory(to: Int16.self).map { Float($0) / 32768 } }
        }
        return out
    }

    private func heard(_ update: Transcript?) {
        guard let update else {
            Log.note("conversation: stream ended")
            onError(.recognition)
            return
        }
        if let muted {
            // A stop word cuts her off. Other words over the reply don't: Deepgram writes down every
            // voice in the room, and in the real room that backup paused the reply for a TV or
            // someone talking 3 times out of 3. The user's own voice is caught by the sound itself
            // (BargeIn), which was right every time.
            let stops = Self.isInterruption(update.text, during: muted)
            if update.final || stops { HeardLog.note("while Vesper speaks: \(update.text)\(stops ? "  → a stop word, she stops" : "")") }
            if stops { onSummon(.interruption) }
            return
        }
        guard now >= deafUntil || VoiceCommand.isHalt(update.text) else { deepgram?.flush(); return }
        // After a turn closed on silence alone, Deepgram still holds those words: skip them.
        var text = Substring(update.text)
        if !consumed.isEmpty {
            if text.hasPrefix(consumed) { text = text.dropFirst(consumed.count) }
            if update.final { consumed = "" }
        }
        lastRaw = update.final ? "" : update.text
        guard var words = firstText(String(text.drop { $0.isWhitespace || $0.isPunctuation })) else { return }
        if let echo, now < echo.until {
            if update.final { self.echo = nil }
            let kept = Echo.strip(words, spoken: echo.text)
            if kept != words {
                Log.note("echo: dropped Vesper's own words")
                if update.final { HeardLog.note("echo: \(words)  → kept: \(kept.isEmpty ? "nothing" : kept)") }
            }
            guard let rest = firstText(kept) else { if update.final { lastText = ""; utteranceStart = nil }; return }
            words = rest
        }
        // Room talk, a TV or a call is not a request: only words meant for Vesper go on, and an
        // unclear interim never opens an app early. A clear "stop" always counts.
        let started = utteranceStart ?? max(clock - 1.2, lastFinal)
        utteranceStart = update.final ? nil : started
        if update.final { lastFinal = clock }
        let level = Hearing.level(recent.audio(since: started))
        let verdict = hearing.verdict(named: update.named, halt: VoiceCommand.isHalt(words), started: started,
                                      openUntil: openUntil, level: level, floor: room.floor,
                                      confidence: update.confidence)
        let measured = "\(Hearing.dB(level)) dBFS, room \(Hearing.dB(room.floor))"
            + (update.confidence.map { String(format: ", sure %.2f", $0) } ?? "")
        guard verdict == .accept else {
            if update.final {
                lastText = ""
                endpoint?.cancel()
                // Only why and how loud, never the words.
                Log.note("heard: ignored, \(verdict.rawValue) (\(measured))")
                HeardLog.note("ignored, \(verdict.rawValue) (\(measured)): \(words)")
                settle() // Words held from before the pause still end the turn.
            }
            return
        }
        endpoint?.cancel()
        pauseWatch?.cancel()
        // Words held from before a pause they talked on through come first.
        let whole = held.map { $0.text + " " + words } ?? words
        let named = update.named || held?.named == true
        if update.final {
            if update.named { learnVoice(level) }
            expect() // They're talking to Vesper: the next few seconds count without the name too.
            lastText = ""
            held = (whole, named, measured, held?.start ?? started)
            settle()
            return
        }
        lastText = whole
        lastNamed = named
        onTranscript(Transcript(text: whole, final: false, named: named))
        watchPause(whole, measured: measured)
        // Rooms where Deepgram never hears a pause: the same words for 2.5 s end the turn.
        endpoint = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2.5)) } catch { return }
            guard let self, conversing, muted == nil, !lastText.isEmpty else { return }
            Log.note("conversation: no new words for 2.5 s")
            consumed = lastRaw
            let said = lastText
            let began = utteranceStart ?? clock - 3
            lastText = ""
            held = nil
            utteranceStart = nil
            lastFinal = clock
            expect()
            deliver(said, named: lastNamed, measured: "no new words for 2.5 s", since: began)
        }
    }
}
