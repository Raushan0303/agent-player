import AppKit

/// Latency measured at key-up, transcript delivery, plan completion and playback start.
private struct TurnTiming {
    let released: TimeInterval
    let words: TimeInterval
    var planned: TimeInterval?
    var brain: String

    func log(audio: TimeInterval?) {
        guard let planned else { return }
        func ms(_ value: Double) -> Int { max(0, Int(value * 1000)) }
        let last = audio.map { "\(ms($0 - planned)) ms" } ?? "none"
        Log.note("turn: release→words \(ms(words - released)) ms, words→plan \(ms(planned - words)) ms (\(brain)), plan→first audio \(last)")
    }
}

/// Both input modes share one planner, one speaker at a time and one visible send countdown.
@MainActor
final class Assistant {
    let state = OrbState()
    lazy var overlay = Overlay(state: state)
    private let input = VoiceInput()
    private let credentials = VoiceCredentials()
    private lazy var speaker = Speaker(credentials: credentials)
    private let keys = HotKeys()
    private let dashboard = Dashboard()
    private let voiceServer = VoiceServer()
    private let call = VoiceCall()
    // A conversation on the Pipecat call (agent-player/voice). The app hears the
    // first sentence itself while the call connects, then hands the mic over.
    private var calling = false
    private var callReady = false
    private var handedOver = false
    private var firstWords: String?
    private var botTalking = false
    /// The words Vesper is saying now.
    private var replying: String?
    /// The reply, paused because the user started talking over it (see `talkedOver`).
    private var paused: (words: String, at: TimeInterval)?
    private var pausedWait: Task<Void, Never>?
    /// When the user's own words last cut a reply short: a "ruko" then is meant for everything.
    private var talkedOverAt: TimeInterval?
    private var callIdle: Task<Void, Never>?
    private var thinkingTimeout: Task<Void, Never>?
    private var feed: Task<Void, Never>?
    private var work: Task<Void, Never>?
    private var hideNotice: Task<Void, Never>?
    private var briefing: Task<Void, Never>?
    private var linger: Task<Void, Never>?
    private var sending: Task<Void, Never>?
    private var brain = Brain.Configuration()
    var activeBrain: Brain.Choice { brain.selection.active }
    var fnEnabled: Bool { keys.fnEnabled }
    private var pushActive = false
    private var releasedAt: TimeInterval?
    private var timing: TurnTiming?
    private let details = DetailCache()
    private var sent: [String: [SentMessage]] = [:]
    private var indexUpdated: TimeInterval = -.infinity
    private var refreshing: Task<Void, Never>?
    private var connecting: Task<Void, Never>?
    private var batch = BriefingBatcher()
    private var index = SessionIndex()
    // The conversation, saved on this Mac so a restart within the hour keeps the thread.
    private var store = HistoryStore.standard
    /// `Vesper --turn` reads what happens through this.
    var observe: ((String) -> Void)?
    var idle: Bool { work == nil && computing == nil }
    private var lines: [HistoryStore.Line] = []
    private var history: [Message] { lines.map { Message(role: $0.role, text: $0.text) } }
    // The hybrid's instant half: the screen moves on the words alone, before any model call.
    private var instant = InstantGate()
    private var instantDone: (action: Instant, sessionID: String?)?
    private var appNames: Set<String> = []
    /// App names as they are written, the most recently used first: hints for Deepgram.
    private var appTerms: [String] = []
    // The computer agent works in the background; a new request steers it.
    private let hands = MacTools()
    private var computing: Task<Void, Never>?
    private var computerTask: String?
    private var lastComputer: (task: String, reply: String, at: TimeInterval)?
    private var heldReply: String?
    private var watchdog: NSObjectProtocol?
    private var computeID = 0
    private var conversation = Conversation()
    private var turnSource = Summon.manual
    private var said: String?          // the sentence being planned; more words join it
    /// Set when a turn starts: the next utterance's first interim starts a fresh instant reading.
    private var instantStale = true
    /// Reflex already thinking about the words so far, before Deepgram closed the sentence
    /// (~0.9 s after they stop). Used only if the final words are the same.
    private var early: (text: String, opened: String?, reply: Task<String?, Never>)?
    private var earlyBusy = false
    private var earlyCount = 0
    /// One word ended by a pause ("Calculator… khol"): joined to the next words if they come soon.
    private var fragment: (text: String, at: TimeInterval)?
    private var saidNamed = false
    private var turn = 0
    private var swallowHalt = false     // the "ruko" that already stopped a send or a reply
    private var sessionEnded: TimeInterval = -.infinity
    private var reconnects: [TimeInterval] = []
    /// What each waiting agent needs, read once per change of its session (NeedReader).
    private struct NeedRead {
        let revision: Double?
        let task: Task<NeedReading?, Never>
        var value: NeedReading?
    }
    private var readings: [String: NeedRead] = [:]
    private var lastReading: Task<NeedReading?, Never>?
    /// The needs Vesper has already told them about, by the session's revision.
    /// Kept across restarts, so a relaunch never repeats one.
    private var toldNeeds = UserDefaults.standard.dictionary(forKey: "toldNeeds") as? [String: Double] ?? [:] {
        didSet { UserDefaults.standard.set(toldNeeds, forKey: "toldNeeds") }
    }
    /// When words last came in, from Deepgram or the Mac's own listener.
    private var heardAt: TimeInterval = -.infinity
    private var askOnSummon: Task<Void, Never>?
    private(set) var wakeEnabled = !UserDefaults.standard.bool(forKey: "disableWake")
    var voice = Voice.selected(UserDefaults.standard.string(forKey: "voiceID")) {
        didSet { UserDefaults.standard.set(voice.rawValue, forKey: "voiceID") }
    }
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    private var busy: Bool {
        if state.session { return state.phase != .listening || state.card != nil }
        return state.phase != .idle || state.lingering
    }
    private static let cancelled = "Cancelled. Nothing was sent."

    /// A voice assistant has to answer at once. Without this, macOS naps an
    /// accessory app with nothing on screen, and its Claude processes with it:
    /// a warm planner then sat on an open connection for 30 seconds.
    private var awake: NSObjectProtocol?

    private func stayAwake() {
        guard awake == nil else { return }
        awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                      reason: "Vesper answers voice requests")
    }

    func start() {
        stayAwake()
        state.quiet = !(UserDefaults.standard.object(forKey: "speakAloud") as? Bool ?? true)
        activateBrain()
        details.onUpdate = { [weak self] in self?.updateCard($0) }
        keys.onFn = { [weak self] in self?.fn($0) }
        overlay.toggle = { [weak self] in self?.toggle() }
        overlay.onCard = { [weak self] in self?.cardAction($0) }
        keys.toggle = { [weak self] in self?.toggle() }
        keys.stop = { [weak self] in self?.stop() }
        _ = keys.install() // ⌃⌥Space, a quiet backup. Voice is the primary way in.
        keys.installDoubleOption() // ⌥ ⌥ opens Vesper.
        dashboard.onError = { [weak self] in self?.showAnswer($0) }
        call.onEvent = { [weak self] in self?.callEvent($0) }
        if Self.callsEnabled { voiceServer.start() }

        input.onSummon = { [weak self] in self?.summoned($0) }
        BargeIn.shared.onTalk { [weak self] in self?.summoned(.bargeIn($0)) }
        input.onTranscript = { [weak self] in self?.transcript($0) }
        input.onLocalWords = { [weak self] in self?.localWords($0) }
        input.onLevel = { [weak self] in self?.state.level = $0 }
        input.onError = { [weak self] issue in self?.failed(issue) }
        input.onNotice = { [weak self] in self?.notice($0) }
        input.busy = { [weak self] in
            guard let self else { return false }
            return work != nil || computing != nil || pushActive || state.phase == .speaking || paused != nil
                || state.card?.sending != nil
        }
        lines = store.load()
        loadAppNames()
        if let agent = ComputerAgent.Configuration() { Task { await ComputerAgent.shared.warm(agent) } }
        watchdog = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            let id = (note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.bundleIdentifier ?? ""
            MainActor.assumeIsolated { self?.activated(id) }
        }
        rest()

        feed = Task { [weak self] in
            await SSE.watch { [weak self] in self?.receive($0) }
        }
    }

    func shutdown() {
        keys.uninstall()
        for task in [feed, work, briefing, hideNotice, linger, sending] { task?.cancel() }
        input.stop()
        input.closeSpare()
        speaker.stop()
        call.stop()
        voiceServer.stop()
        refreshing?.cancel()
        connecting?.cancel()
        Task { await WarmClaude.shared.stop() }
        Task { await Reflex.brain.stop() }
        Task { await Reflex.early.stop() }
        Task { await NeedReader.brain.stop() }
        askOnSummon?.cancel()
        computing?.cancel()
        Task { await ComputerAgent.shared.shutdown() }
        if let watchdog { NSWorkspace.shared.notificationCenter.removeObserver(watchdog) }
    }

    /// `Vesper --turn "settings khol"`: the whole turn pipeline with no microphone,
    /// no sound and a throwaway history.
    func startHeadless() {
        stayAwake()
        VoiceInput.off = true
        state.quiet = true
        store = HistoryStore(url: FileManager.default.temporaryDirectory.appendingPathComponent("vesper-turn-\(UUID().uuidString).json"))
        activateBrain()
        details.onUpdate = { [weak self] in self?.updateCard($0) }
        dashboard.onError = { [weak self] in self?.showAnswer($0) }
        loadAppNames()
        if let agent = ComputerAgent.Configuration() { Task { await ComputerAgent.shared.warm(agent) } }
        prefetch()
    }

    func typed(_ text: String) {
        instant.reset()
        instantDone = nil
        turnSource = .push(now)
        prefetch()
        startTurn(text, named: true, push: true)
    }

    // MARK: Settings

    func toggleFn() { keys.fnEnabled.toggle() }

    private func activateBrain() {
        Log.note("brain: \(brain.route?.name ?? "max (claude unavailable)")")
        if brain.selection.missingKey, !UserDefaults.standard.bool(forKey: "missingAPIShown") {
            UserDefaults.standard.set(true, forKey: "missingAPIShown")
            notice("Claude API needs a key in .env. Using Claude Max.")
        }
        if let route = brain.route, activeBrain == .max {
            Task { await Brain.warm(route) }
        } else {
            Task { await WarmClaude.shared.stop() }
        }
    }

    func selectBrain(_ choice: Brain.Choice, spoken: Bool = false) {
        UserDefaults.standard.set(choice.rawValue, forKey: "brain")
        brain = Brain.Configuration()
        activateBrain()
        if !spoken { interrupt(keepSend: true) }
        if calling && activeBrain != .api {
            endCall()
            resumeConversation()
        }
        if spoken {
            let reply = brain.selection.missingKey ? "API key नहीं है, Max पे हूँ।"
                : activeBrain == .api ? "ठीक है, API पे हूँ।" : "ठीक है, Max पे हूँ।"
            respond(reply, force: true)
        } else if !pushActive, state.session || state.phase != .idle || state.card != nil {
            settle()
        }
    }

    func toggleWake() {
        wakeEnabled.toggle()
        UserDefaults.standard.set(!wakeEnabled, forKey: "disableWake")
        if !busy { rest() }
    }

    func toggleQuiet() {
        state.quiet.toggle()
        UserDefaults.standard.set(!state.quiet, forKey: "speakAloud")
        guard state.quiet, state.phase == .speaking else { return }
        if calling { call.say("interrupt", [:]) }
        interrupt(keepSend: true)
        settle()
    }

    // MARK: Turn flow

    func toggle() {
        if pushActive { cancelPush() }
        else if state.session { goToSleep() }
        else { begin(.manual) }
    }

    func stop() {
        if calling { call.say("interrupt", [:]) }
        if pushActive {
            cancelPendingSend()
            cancelPush()
            return
        }
        if stopCurrent() { return }
        if state.session { goToSleep(notice: nil) } else { rest() }
    }

    private func stopCurrent() -> Bool {
        let stoppedComputer = stopComputer()
        guard work != nil || state.phase == .speaking || state.phase == .thinking || state.card?.sending != nil else {
            if stoppedComputer { notice("Theek hai, rok diya."); settle() }
            return stoppedComputer
        }
        interrupt()
        settle()
        return true
    }

    private func fn(_ event: FnHold.Event) {
        switch event {
        case .press(let time):
            if calling {
                call.say("interrupt", [:])
                firstWords = nil
                interrupt(keepSend: true)
                phase(.listening)
            } else {
                interrupt(keepSend: true)
                instant.reset()
                instantDone = nil
                pushActive = true
                turnSource = .push(time)
                phase(.listening)
                overlay.present()
                input.listen(.push(time), credential: credentials.deepgram, projects: vocabulary)
                prefetch()
            }
            let defaults = UserDefaults.standard
            if !defaults.bool(forKey: "fnTipShown"),
               let usage = defaults.persistentDomain(forName: "com.apple.HIToolbox")?["AppleFnUsageType"],
               let value = Int(String(describing: usage)), value != 0 {
                defaults.set(true, forKey: "fnTipShown")
                notice("Fn also opens the emoji picker. In System Settings › Keyboard, set “Press 🌐 key to” to “Do Nothing”.")
            }
        case .release(let time):
            guard pushActive else { return }
            releasedAt = time
            phase(.thinking)
            input.releasePush()
        case .cancel:
            if pushActive { cancelPush() }
        }
    }

    private func cancelPush() {
        pushActive = false
        releasedAt = nil
        input.discardPush()
        if state.session { resumeConversation() }
        settle()
    }

    private func resumeConversation() {
        guard state.session, !calling else { return }
        input.listen(.manual, credential: credentials.deepgram, projects: vocabulary,
                     continuous: true, resuming: true)
        input.expect()
    }

    private func begin(_ source: Summon) {
        if let last = lines.last, Date().timeIntervalSince1970 - last.at > 30 * 60 {
            lines.removeAll()
            store.save([])
        }
        turnSource = source
        // Talking over a reply opens a conversation without stopping the reply: it may go on.
        if case .bargeIn = source { linger?.cancel() } else { interrupt() }
        state.session = true
        state.lingering = false
        phase(.listening)
        overlay.present()
        input.listen(source, credential: credentials.deepgram, projects: vocabulary, continuous: true)
        input.expect() // Just woken: the first words need no name.
        prefetch()
        connectIfReady()
        switch source {
        case .wake, .manual: askIfWaiting()
        default: break
        }
    }

    /// Just "Vesper", nothing after it, while an agent is waiting on them: Vesper says what it
    /// needs. Anything they say first comes first; the card waits.
    private func askIfWaiting() {
        askOnSummon?.cancel()
        let summonedAt = now, start = turn
        askOnSummon = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2.2)) } catch { return }
            guard let self, turn == start, state.session, state.phase == .listening, work == nil,
                  computing == nil, said == nil, heardAt < summonedAt, state.card?.sending == nil,
                  let session = untoldNeed() else { return }
            Log.note("need: telling them on summon")
            askFor(session)
        }
    }

    private func untoldNeed() -> Session? {
        let cutoff = Date().timeIntervalSince1970 * 1000 - 86_400_000
        return index.sessions.values
            .filter { $0.signal == .needsYou && ($0.updatedAt ?? 0) > cutoff && toldNeeds[$0.id] != ($0.updatedAt ?? 0) }
            .max { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }
    }

    /// An agent waiting on them, told the way a person would: the bigger card, and a line or two
    /// on what it needs and how to give it.
    private func askFor(_ session: Session) {
        let weekAgo = Date().timeIntervalSince1970 * 1000 - 7 * 86_400_000
        toldNeeds = toldNeeds.filter { $0.value > weekAgo }
        toldNeeds[session.id] = session.updatedAt ?? 0
        let reading = read(session)
        focus(enriched(session))
        let start = turn, id = session.id, asked = now
        Task { [weak self] in
            let value = await reading?.value
            for _ in 0..<40 where self?.work != nil { try? await Task.sleep(for: .milliseconds(100)) }
            guard let self, turn == start, cardID == id, heardAt < asked, work == nil,
                  state.phase != .speaking else { return }
            let project = enriched(session).project
            let line = value?.say ?? "\(project) को आपका input चाहिए। Details card पे हैं।"
            conversation.remember(line, ids: [id])
            remember("assistant", line)
            respond(line)
        }
    }

    /// One Claude call per change of a waiting session, one at a time: what it needs, the
    /// steps, and whether it's a key. The card grows when the answer comes.
    @discardableResult
    private func read(_ session: Session) -> Task<NeedReading?, Never>? {
        guard session.signal == .needsYou, let agent = ComputerAgent.Configuration() else { return nil }
        if let entry = readings[session.id], entry.revision == session.updatedAt { return entry.task }
        let id = session.id, revision = session.updatedAt
        let project = firstText(session.projectName) ?? "Agent"
        let asks = NeedCard(session: session).ask
        let detail = details.prefetch(session)
        let previous = lastReading
        let task = Task { [weak self] () -> NeedReading? in
            _ = await previous?.value
            let request = NeedReader.request(project: project, need: asks, details: await detail.value)
            let started = ProcessInfo.processInfo.systemUptime
            let reply = try? await NeedReader.brain.ask(request, path: agent.claude, model: agent.model)
            guard let reading = reply.flatMap(NeedReader.decode) else {
                Log.note("need: couldn't read what \(project) needs")
                return nil
            }
            let ms = Int((ProcessInfo.processInfo.systemUptime - started) * 1000)
            Log.note("need: read \(project) in \(ms) ms" + (reading.secret != nil ? ", wants a key" : "")
                     + (reading.guide ? ", can guide" : ""))
            guard let self, readings[id]?.revision == revision else { return reading }
            readings[id]?.value = reading
            updateCard(id)
            return reading
        }
        readings[id] = NeedRead(revision: revision, task: task)
        lastReading = task
        return task
    }

    /// The Pipecat voice call (WebRTC in a web view) only when asked for with VESPER_VOICE_CALL=1.
    /// The user wants conversations on Vesper's own loop (Deepgram over a WebSocket): with an API
    /// key in .env the call used to take over every conversation by itself.
    nonisolated static var callsEnabled: Bool { Secrets.settings()["VESPER_VOICE_CALL"] == "1" }

    private func connectIfReady() {
        guard Self.callsEnabled, state.session, !pushActive, !calling, activeBrain == .api else { return }
        connecting?.cancel()
        connecting = Task { [weak self] in
            guard let self, await voiceServer.check(), voiceServer.ready, !Task.isCancelled,
                  activeBrain == .api, state.session, !calling, !pushActive, state.phase == .listening else { return }
            startCall()
        }
    }

    private func goToSleep(notice text: String? = "Sleeping. Say “Vesper” when you need me.", keepCard: Bool = false) {
        interrupt()
        if keepCard, state.card != nil {
            finishSession()
            settle()
        } else { rest() }
        if let text { notice(text) }
    }

    private func finishSession() {
        if calling { endCall() }
        guard state.session else { return }
        sessionEnded = now
        state.session = false
        sent.removeAll()
        if activeBrain == .max { Task { await WarmClaude.shared.replace() } }
    }

    private func rest() {
        finishSession()
        said = nil
        swallowHalt = false
        linger?.cancel()
        state.lingering = false
        phase(.idle)
        if state.hint.isEmpty { overlay.hide() }
        overlay.hideCard()
        input.monitor(wake: wakeEnabled)
    }

    private func interrupt(keepSend: Bool = false) {
        turn &+= 1
        speaker.stop()
        replying = nil
        paused = nil
        pausedWait?.cancel()
        work?.cancel()
        work = nil
        connecting?.cancel()
        said = nil
        timing = nil
        releasedAt = nil
        linger?.cancel()
        state.lingering = false
        if !keepSend { cancelPendingSend() }
    }

    private func summoned(_ source: Summon) {
        guard !pushActive else { return }
        switch source {
        case .interruption:
            if state.phase == .speaking || work != nil || state.card?.sending != nil || computing != nil {
                interrupt()
                stopComputer()
                swallowHalt = true
                settle()
            }
            return
        case .followUp: guard state.lingering else { return }
        case .manual, .wake: if state.session { return }
        case .push: return
        case .bargeIn(let onset):
            talkedOver(at: onset)
            return
        }
        begin(source)
    }

    // MARK: Talking over Vesper (barge-in)

    /// The user started talking while Vesper speaks, as in a real conversation (and as Pipecat
    /// does it): the sound pauses at once and Vesper listens. Their words end the reply and become
    /// the next turn; a cough, a "hmm" or nothing at all lets the reply go on. Work running in the
    /// background is not touched: only "ruko"/"stop" stops that.
    private func talkedOver(at onset: TimeInterval) {
        guard !calling, !pushActive, paused == nil, state.phase == .speaking, let words = replying else {
            // Words over a reply that has already ended: a mute left behind must not swallow them.
            if !calling, paused == nil, state.phase == .listening, input.isMuted {
                Log.note("barge-in: the reply had ended, listening again")
                input.unmute()
            }
            return
        }
        speaker.hold()
        paused = (words, now)
        Log.note(String(format: "barge-in: the reply paused %.0f ms after the user began", max(0, BargeIn.clock - onset) * 1000))
        if !(state.session && input.conversing) { begin(.bargeIn(onset)) }
        input.hearOver(words, since: onset)
        phase(.listening)
        waitForWords()
    }

    /// Deepgram sends the first words about a second after they are said.
    private func waitForWords(_ extra: Int = 0) {
        pausedWait?.cancel()
        pausedWait = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(extra == 0 ? 1.8 : 1)) } catch { return }
            guard let self, paused != nil else { return }
            // Still talking, only no words back yet.
            if extra < 2, now - input.lastSpeech < 0.4 { waitForWords(extra + 1); return }
            resumeReply("no words")
        }
    }

    /// Words heard while the reply is paused. Real words stop it for good and go on as the next
    /// turn. A "hmm" or a word of the reply itself doesn't count yet: false drops the update.
    private func confirmTalkOver(_ update: Transcript) -> Bool {
        guard let held = paused else { return true }
        let real = update.text.split(whereSeparator: \.isWhitespace).map(Echo.key)
            .filter { !$0.isEmpty && !Self.backchannel.contains($0) }
        let reply = held.words.split(whereSeparator: \.isWhitespace).map(Echo.key)
        let new = real.filter { word in !reply.contains { Echo.same($0, word) } }
        guard !new.isEmpty || real.count >= 2 || VoiceCommand.isHalt(update.text) else {
            if update.final { resumeReply(real.isEmpty ? "only a “hmm”" : "only the reply's echo") }
            return false
        }
        paused = nil
        pausedWait?.cancel()
        speaker.stop()
        replying = nil
        talkedOverAt = now
        remember("assistant", "[the user talked over this reply and cut it short]")
        Log.note("barge-in: the user's own words, the reply stops")
        return true
    }

    /// Sounds that keep a listener going rather than ask for the turn.
    nonisolated static let backchannel: Set<String> = [
        "hmm", "hm", "hmmm", "mm", "mhm", "uh", "um", "ah", "oh", "haan", "han", "haa", "ha", "accha", "acha",
        "achha", "ok", "okay", "हम्म", "हम", "हां", "हा", "अच्छा", "ओके", "ओह", "आह", "उम्म"
    ]

    /// Nothing that counted was said: the reply goes on from the sample where it paused.
    private func resumeReply(_ why: String) {
        guard let held = paused else { return }
        paused = nil
        pausedWait?.cancel()
        if why == "no words" { BargeIn.shared.falseAlarm() }
        Log.note("barge-in: \(why), the reply goes on")
        phase(.speaking)
        if state.session && input.conversing && !calling { input.mute(during: held.words) }
        speaker.resume()
    }

    // MARK: Context gathered during recording

    private var cardID: String? {
        state.card?.mode == .queue ? nil : state.card?.needs.first?.id
    }

    private func prefetch() {
        if let route = brain.route { Task { await Brain.warm(route) } }
        if let agent = ComputerAgent.Configuration() {
            Task { await ComputerAgent.shared.warm(agent) }
            Task { await Reflex.brain.warm(path: agent.claude, model: agent.model) }
            Task { await Reflex.early.warm(path: agent.claude, model: agent.model) }
        }
        prefetchLikely()
        guard now - indexUpdated > 10, refreshing == nil else { return }
        let version = indexUpdated
        refreshing = Task { [weak self] in
            guard let self else { return }
            defer { refreshing = nil }
            guard let sessions = try? await API.sessions(), !Task.isCancelled, indexUpdated == version else { return }
            receive(.sessions(sessions, full: true))
            prefetchLikely()
        }
    }

    private func prefetchLikely() {
        let ids = [cardID, conversation.sessionID].compactMap { $0 } + pendingNeeds().map(\.id)
        for id in Set(ids) {
            if let session = index.sessions[id] { details.prefetch(session) }
        }
    }

    private func interim(_ words: String) {
        heardAt = now
        for session in index.subjects(words) { details.prefetch(session) }
        // Fn held, or a conversation they opened: the screen moves as soon as the words are
        // clear, not a second later when Deepgram closes the sentence. The final words still
        // open the same apps, so this only makes it earlier, never more.
        let conversing = state.session && input.conversing
        guard pushActive || conversing else { return }
        if !pushActive && instantStale { instant.reset(); instantDone = nil }
        instantStale = false
        if let action = instant.interim(instantReading(fragmentJoined(words))) {
            Log.note("instant: from the words so far, before the sentence closed")
            fire(action)
        }
        startEarly(fragmentJoined(words))
    }

    /// They have gone quiet and Deepgram's words are in, but it confirms the sentence only ~0.9 s
    /// later. Reflex starts now on its own warm process; nothing is done until the final words match.
    private func startEarly(_ text: String) {
        guard state.phase == .listening, work == nil, now - input.lastSpeech >= 0.15,
              let agent = ComputerAgent.Configuration() else { return }
        if let early, Reflex.sameWords(early.text, text) { return }
        // One call at a time, two per sentence: a call is never cancelled (that restarts Claude).
        guard !earlyBusy, earlyCount < 2, let direct = directComputer(text, log: false), !direct.steering else { return }
        let opened = openedApp
        let request = Reflex.request(text, opened: opened)
        earlyBusy = true
        earlyCount += 1
        let reply = Task { [weak self] in
            let reply = try? await Reflex.early.ask(request, path: agent.claude, model: agent.model)
            self?.earlyBusy = false
            return reply
        }
        early = (text, opened, reply)
        Log.note("reflex: early start on the words so far")
    }

    private var openedApp: String? {
        if case .app(let name)? = instantDone?.action { name } else { nil }
    }

    /// Right after the name, the Mac's own recognizer hears the words before Deepgram's socket
    /// is open. Only an app beside an open verb acts on them; everything else waits for Deepgram.
    private func localWords(_ words: String) {
        heardAt = now
        guard state.session, input.conversing, !pushActive,
              let reading = instantReading(Instant.fromMac(words, apps: appNames)), case .app = reading.action else { return }
        if instantStale { instant.reset(); instantDone = nil }
        instantStale = false
        guard let action = instant.interim(reading) else { return }
        Log.note("instant: heard on the Mac, before Deepgram")
        fire(action)
    }

    private func transcript(_ update: Transcript) {
        if !update.final { interim(update.text) }
        if pushActive && state.card?.sending != nil && VoiceCommand.isHalt(update.text) {
            cancelPendingSend()
        }
        if pushActive {
            guard update.final else { return }
            pushActive = false
            if state.session { resumeConversation() }
            else { input.monitor(wake: wakeEnabled, stopOnly: true) }
            guard let words = firstText(update.text) else { releasedAt = nil; settle(); return }
            if VoiceCommand.isHalt(words) {
                cancelPendingSend()
                if stopComputer() { notice("Theek hai, rok diya.") }
                settle()
                return
            }
            startTurn(words, named: true, released: releasedAt, push: true)
            return
        }
        if calling { firstSentence(update); return }
        if state.session && input.conversing { heard(update); return }
        guard state.phase == .listening, update.final else { return }
        finishSession()
        input.monitor(wake: wakeEnabled)
        startTurn(update.text, named: update.named)
    }

    private func heard(_ update: Transcript) {
        if paused != nil, !confirmTalkOver(update) { return }
        heardAt = now
        if state.card?.sending != nil, cancelPendingSend() { swallowHalt = true }
        if !update.final, VoiceCommand.isHalt(update.text), work != nil {
            _ = stopCurrent()
            swallowHalt = true
        }
        guard update.final else { return }
        let text = update.text
        if VoiceCommand.isSleep(text) { goToSleep(); return }
        if VoiceCommand.isHalt(text) {
            if let at = talkedOverAt, now - at < 8 {
                // "ruko" said over a reply: an interrupt command. The reply has stopped; so does any work.
                talkedOverAt = nil
                swallowHalt = false
                if stopComputer() { notice("Theek hai, rok diya.") }
                interrupt()
                settle()
                return
            }
            if swallowHalt || stopCurrent() {
                swallowHalt = false
                if calling { phase(.listening) }
                return
            }
            goToSleep()
            return
        }
        swallowHalt = false
        talkedOverAt = nil
        var words = text, named = update.named
        if let previous = said, work != nil, state.phase == .thinking, VoiceCommand.brainChoice(text) == nil {
            words = previous + " " + text
            named = named || saidNamed
        }
        let lastVoice = input.lastSpeech
        let endpoint = !calling && lastVoice > 0 && now - lastVoice < 5 ? lastVoice : nil
        startTurn(words, named: named, released: releasedAt ?? endpoint)
    }

    private func startTurn(_ words: String, named: Bool, released: TimeInterval? = nil, push: Bool = false) {
        let arrived = now
        interrupt(keepSend: push)
        // Kept if this utterance's interim words already opened something; reset if none came.
        if !push && instantStale {
            instant.reset()
            instantDone = nil
        }
        instantStale = true
        earlyCount = 0
        let words = push ? words : fragmentJoined(words)
        if let early, !Reflex.sameWords(early.text, words) { self.early = nil }
        fragment = nil
        said = push ? nil : words
        saidNamed = named
        let id = turn
        timing = TurnTiming(released: released ?? arrived, words: arrived, brain: "local")
        phase(.thinking)
        work = Task { [weak self] in
            guard let self, !Task.isCancelled else { return }
            await handle(words, named: named)
            guard turn == id else { return }
            said = nil
            work = nil
        }
    }

    private func handle(_ text: String, named: Bool) async {
        let card = state.card
        let last = conversation.sessionID.flatMap { index.sessions[$0] }.map(enriched)
        let focused = card?.mode == .queue ? nil : card?.needs.first ?? last
        let command = VoiceCommand.interpret(text, sessionID: focused?.id ?? conversation.sessionID,
                                             options: focused?.options ?? [], projects: index.projects)
        let words = text.split { !$0.isLetter && !$0.isNumber }.count
        if case .brain(let choice) = command {
            selectBrain(choice, spoken: true)
            return
        }
        guard !Safety.requestsAppControl(text) else { notice(Safety.refusal); settle(); return }
        guard named || (VoiceCommand.readable(text) && !(state.session && command == .question && words < 2)) else {
            // Never the words themselves: only why, so a lost turn shows up in the log.
            if VoiceCommand.readable(text) {
                Log.note("dropped: one word, kept 4 s to join the next words")
                fragment = (text, now)
            } else {
                Log.note("dropped: unreadable script (\(VoiceCommand.scriptMix(text)))")
            }
            settle()
            return
        }
        // The hybrid: the screen moves now. A bare command ("doubt wala khol", "settings khol")
        // is answered without Claude; anything more goes to Claude, told what is already done.
        let reading = instantReading(text)
        if let action = instant.final(reading) { fire(action) }
        if let reading, reading.pure, let done = instantDone, done.action == reading.action {
            timing?.planned = now
            remember("user", text)
            // The screen moving is the answer, as with Spotlight: nothing is said.
            remember("assistant", "[done: \(reading.action.done(done.sessionID))]")
            respond("")
            return
        }
        // A plain Mac job skips the planner. FreeFlow's way first: one quick call turns it into
        // actions Vesper does itself. The agent takes what needs eyes on the screen, and follow-ups
        // to a job it is doing or a question it asked.
        if let direct = directComputer(text) {
            remember("user", text)
            if !direct.steering, await reflex(text) { return }
            guard !Task.isCancelled else { return }
            timing?.brain = "direct"
            timing?.planned = now
            compute(direct.request)
            respond("")
            return
        }
        // Local commands are instantaneous. Questions, including short project questions,
        // need the same context and spoken story as longer turns.
        let local = Self.quick(command, words: words) && !VoiceCommand.needsExplanation(text, command: command)
            && instantDone == nil
        if !local, let route = brain.route {
            do {
                try await orchestrate(text, via: route, named: named)
                return
            } catch {
                guard !Task.isCancelled, !(error is CancellationError) else { return }
                Log.note("planner unavailable, using local commands")
            }
        }
        guard !Task.isCancelled else { return }
        timing?.planned = now
        if command != .dismiss && command != .speak { remember("user", text) }
        do {
            switch command {
            case .brain: break
            case .dismiss:
                closeCard()
                respond("")
            case .back:
                try await dashboard.back()
                try Task.checkCancellation()
                closeCard()
                respond("")
            case .show(let id):
                try openTask(id)
                respond("")
            case .expand:
                if let focused { focus(focused); respond("") }
                else if let id = conversation.sessionID, let session = index.sessions[id] {
                    focus(NeedCard(session: session))
                    respond("")
                } else { showQueue(); respond(queueReply) }
            case .speak:
                respond(firstText(conversation.story) ?? "किस काम के बारे में?", force: true)
            case .pending:
                showQueue()
                respond(queueReply)
            case .project(let name):
                guard let need = need(for: name) else { throw ServiceError.unknownProject }
                focus(need)
                respond("")
            case .choose(let choice):
                choose(choice, card: card, focused: focused)
            case .instruct:
                // A failed plan must not turn an ambiguous instruction into an automatic send.
                respond("Instruction समझ नहीं आया, एक बार फिर बोलो।")
            case .question:
                respond("अभी जवाब नहीं मिल पाया।")
            }
        } catch {
            if !Task.isCancelled { showAnswer(explain(error)) }
        }
    }

    nonisolated static func quick(_ command: VoiceCommand, words: Int) -> Bool {
        switch command {
        case .brain: true
        case .instruct, .question: false
        case .dismiss, .speak, .choose, .back: words <= 5
        case .show, .expand, .pending, .project: words <= 6
        }
    }

    func openDashboard() { dashboard.home() }

    // MARK: Orchestrating

    private func orchestrate(_ text: String, via route: Brain.Route, named: Bool) async throws {
        timing?.brain = activeBrain.rawValue
        let namedSubjects = index.subjects(text)
        let subjects = namedSubjects.isEmpty
            ? index.subjects("", cardID: cardID, lastID: conversation.sessionID) : namedSubjects
        async let context = details.load(subjects)
        let screen = await screen()
        var loaded = await context
        try Task.checkCancellation()
        // A revision can change while the request is being assembled. Never hand the
        // planner stale options or links. The index still supplies a minimal brief.
        for subject in subjects {
            guard let current = index.sessions[subject.id] else { loaded[subject.id] = nil; continue }
            if loaded[subject.id] == nil || current.updatedAt != subject.updatedAt {
                loaded[subject.id] = SessionDetails(project: current.projectName, task: current.current?.task,
                                                    now: current.current?.headline, links: SessionDetails
                                                        .reviewLinks(current.current?.review).map(\.absoluteString))
            }
        }
        let date = Date()
        let sessions = Orchestrator.catalogue(Array(index.sessions.values), including: Set(loaded.keys), now: date)
        let request = Orchestrator.request(text, sessions: sessions, screen: screen,
                                           history: history, named: named, details: loaded, now: date,
                                           done: instantDone.map { $0.action.done($0.sessionID) },
                                           computer: computerStatus)
        let result = try await Brain.plan(request, via: route)
        try Task.checkCancellation()
        timing?.planned = now
        guard result.actions.contains(where: { $0.kind != nil }) || firstText(result.say) != nil else {
            Log.note("plan: nothing to do (\(named ? "named" : "not named"), \(text.split(separator: " ").count) words)")
            settle()
            return
        }
        let plan = result.focused(on: namedSubjects).restricted(to: sessions)
        observe?("PLAN: " + plan.actions.map { [$0.type, index.sessions[$0.session_id]?.projectName].compactMap { $0 }.joined(separator: " ") }
            .joined(separator: ", ") + (plan.say.isEmpty ? "" : " | say"))
        let did = plan.actions.compactMap { step -> String? in
            guard step.kind != nil else { return nil }
            return [step.type, index.sessions[step.session_id]?.projectName].compactMap { $0 }.joined(separator: " ")
        }
        remember("user", text)
        remember("assistant", plan.say + (did.isEmpty ? "" : " [did: \(did.joined(separator: ", "))]"))
        try await execute(plan, context: loaded)
    }

    private func execute(_ plan: Plan, context: [String: SessionDetails]) async throws {
        let explicit = plan.actions.contains { $0.kind == .speak }
        var reply = plan.say
        for step in plan.actions.prefix(3) {
            try Task.checkCancellation()
            let need = index.sessions[step.session_id].map(NeedCard.init)
            switch step.kind {
            case .showPending?:
                showQueue()
            case .showTask?:
                if let need, need.signal == .needsYou, firstText(reply) == nil, let session = index.sessions[need.id] {
                    askFor(session)
                } else if let need { focus(need) }
            case .openTask?:
                if let need { try openTask(need.id) }
            case .openURL?:
                guard let need, let url = URL(string: step.text),
                      context[need.id]?.safeLinks.contains(url) == true else {
                    reply = "Review link नहीं मिला।"
                    continue
                }
                openReview(url)
            case .openDashboard?:
                dashboard.home()
            case .goBack?:
                try await dashboard.back()
                try Task.checkCancellation()
                closeCard()
            case .send?:
                guard let need, let message = firstText(step.text) else { continue }
                if !startSending(need, text: message) { return }
            case .dismiss?:
                closeCard()
            case .computer?:
                guard let request = firstText(step.text) else { continue }
                compute(request)
            case .speak?, nil: break
            }
        }
        if let id = cardID { conversation.remember(reply, ids: [id]) }
        else if let id = plan.actions.first(where: { !$0.session_id.isEmpty })?.session_id {
            conversation.remember(reply, ids: [id])
        }
        respond(reply, force: explicit)
    }

    private func openReview(_ url: URL) {
        guard Safety.allows(url) else { return }
        NSWorkspace.shared.open(url)
    }

    /// What is on screen, so "isko", "it" and "there" mean something to the model.
    private func screen() async -> Orchestrator.Screen {
        var screen = Orchestrator.Screen()
        if let card = state.card {
            if card.mode == .queue {
                screen.card = "pending list: " + card.needs.enumerated()
                    .map { "\($0.offset + 1). \($0.element.project) (id=\($0.element.id))" }.joined(separator: ", ")
            } else if let need = card.needs.first {
                screen.card = "\(need.project)'s task (id=\(need.id))"
            }
        }
        if let route = await dashboard.route() {
            screen.dashboard = route.hasPrefix("#/s/") ? "task page id=\(route.dropFirst(4))" : "home, all tasks"
        }
        return screen
    }

    // MARK: Cards and playback

    private func present(_ card: VesperCard) {
        // A second Fn turn can change the subject while a send is still counting down.
        var card = card
        if let pending = state.card?.sending { card.sending = pending }
        if card.stored == nil, card.needs.first?.id == state.card?.needs.first?.id { card.stored = state.card?.stored }
        state.card = card
        overlay.showCard()
    }

    private func respond(_ text: String, force: Bool = false) {
        if let words = firstText(text) { observe?("SAY: " + words) }
        if timing?.planned == nil { timing?.planned = now }
        guard let words = firstText(text), force || !state.quiet else {
            timing?.log(audio: nil)
            timing = nil
            settle()
            return
        }
        if timing?.brain == "local" { remember("assistant", words) }
        if calling {
            call.say("speak", ["text": words])
            expectAnswer()
            fadeCard()
            return
        }
        linger?.cancel()
        state.lingering = false
        overlay.present()
        phase(.speaking)
        if state.session { input.mute(during: words) }
        else { input.monitor(wake: wakeEnabled, speaking: words) }
        replying = words
        speaker.say(words, voice: voice, started: { [weak self] in self?.firstAudio() }) { [weak self] in
            self?.replying = nil
            self?.settle()
        }
    }

    private func firstAudio() {
        timing?.log(audio: now)
        timing = nil
    }

    private func settle() {
        guard !pushActive, paused == nil else { return }
        if let held = heldReply, work == nil {
            heldReply = nil
            speakComputer(held)
            return
        }
        if state.session {
            if !calling { input.unmute() }
            // Vesper just answered or acted: a reply in the next few seconds needs no name.
            input.expect()
            phase(botTalking ? .speaking : .listening)
            overlay.present()
            fadeCard()
            connectIfReady()
            return
        }
        if state.hint.isEmpty { overlay.hide() }
        if case .push = turnSource {
            // Push-to-talk doesn't open a hands-free conversation in the background.
            phase(.idle)
            state.lingering = state.card != nil
            input.monitor(wake: wakeEnabled, stopOnly: state.card?.sending != nil || computing != nil)
            fadeCard()
            return
        }
        lingerForFollowUp(seconds: state.card == nil ? Conversation.followUpSeconds : 30)
    }

    private func fadeCard() {
        linger?.cancel()
        // A key still to paste stays until it's saved or closed: getting one can take minutes.
        guard let mode = state.card?.mode, state.card?.awaitingKey != true else { return }
        linger = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(mode == .peek ? 20 : 45)) } catch { return }
            guard let self, state.phase == .listening || state.phase == .idle, !pushActive,
                  state.card?.sending == nil else { return }
            state.lingering = false
            overlay.hideCard()
        }
    }

    private func closeCard() {
        guard state.card?.sending == nil else { return }
        linger?.cancel()
        overlay.hideCard()
    }

    private func showAnswer(_ text: String) {
        notice(text)
        settle()
    }

    private func enriched(_ session: Session) -> NeedCard {
        var need = NeedCard(session: session, details: details.cached(session), sent: sent[session.id] ?? [])
        if let entry = readings[session.id], entry.revision == session.updatedAt { need.reading = entry.value }
        return need
    }

    private func updateCard(_ id: String) {
        guard state.card?.mode == .overview, cardID == id, let session = index.sessions[id] else { return }
        let need = enriched(session)
        if state.card?.needs.first != need {
            state.card?.needs = [need]
            overlay.showCard()
        }
    }

    private func focus(_ need: NeedCard) {
        guard let session = index.sessions[need.id] else { return }
        details.prefetch(session)
        conversation.remember("Ye raha \(need.project) ka kaam.", ids: [need.id])
        present(VesperCard(mode: .overview, needs: [enriched(session)]))
    }

    private var queueReply: String {
        state.card?.needs.isEmpty == true ? "अभी कुछ pending नहीं है।" : "ये रहे pending काम।"
    }

    private func showQueue() {
        present(VesperCard(mode: .queue, needs: pendingNeeds()))
    }

    private func pendingNeeds() -> [NeedCard] {
        let cutoff = Date().timeIntervalSince1970 * 1000 - 3 * 86_400_000
        var seen = Set<String>()
        return index.sessions.values
            .filter { $0.signal == .needsYou && ($0.updatedAt ?? 0) > cutoff }
            .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
            .filter { seen.insert(firstText($0.projectName) ?? $0.id).inserted }
            .prefix(5)
            .map(NeedCard.init)
    }

    private func need(for project: String) -> NeedCard? {
        let sessions = index.sessions.values.filter { $0.projectName == project }
        let newest: (Session, Session) -> Bool = { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }
        return sessions.max(by: newest).map(enriched)
    }

    private func openTask(_ id: String) throws {
        guard let session = index.sessions[id] else { throw ServiceError.unknownProject }
        try dashboard.show(id: id)
        focus(NeedCard(session: session))
    }

    private func choose(_ choice: Choice, card: VesperCard?, focused: NeedCard?) {
        if let card, card.mode == .queue {
            if case .ordinal(let index) = choice, card.needs.indices.contains(index) {
                focus(card.needs[index])
                respond("ये रहा काम।")
            } else { respond("कौन सा project खोलूँ?") }
            return
        }
        guard let need = focused else {
            respond("किस task का जवाब दूँ?")
            return
        }
        guard let option = choice.pick(from: need.options) else {
            respond(need.options.isEmpty ? "Agent को क्या बोलूँ?" : "कौन सा option भेजूँ?")
            return
        }
        if startSending(need, text: option) { respond("ठीक है, भेज रहा हूँ।") }
    }

    // MARK: Answering an agent

    @discardableResult
    private func startSending(_ need: NeedCard, text: String) -> Bool {
        guard index.sessions[need.id] != nil else { showAnswer(ServiceError.unknownProject.explanation); return false }
        guard !Safety.requestsAppControl(text) else { showAnswer(Safety.refusal); return false }
        guard state.card?.sending == nil else { showAnswer("A message is already counting down."); return false }
        linger?.cancel()
        focus(need)
        state.card?.sending = .init(need: need, text: text, seconds: 4)
        overlay.showCard()
        _ = keys.enableEscape(true)
        sending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, state.card?.sending != nil else { return }
            sending = nil
            state.card?.sending = nil
            state.card?.hint = "Sending…"
            phase(state.phase)
            do {
                let fork = try await waitUntilQuiet(need)
                try await API.reply(to: need.id, text: text, fork: fork)
                sent[need.id, default: []].append(SentMessage(text: text, date: Date()))
                remember("assistant", "[sent to \(need.project), id=\(need.id)] \(text.prefix(240))")
                updateCard(need.id)
                if state.card?.sending == nil {
                    state.card?.hint = nil
                    state.card?.sent = fork ? "Sent to a copy of \(need.project)." : "Sent to \(need.project)."
                }
                dashboard.live(.init(phase: "idle", doing: "Sent to \(need.project)"))
            } catch {
                state.card?.hint = "Couldn’t send to \(need.project). Try the dashboard."
            }
            overlay.showCard()
            if !pushActive && work == nil && state.phase != .speaking { settle() }
        }
        return true
    }

    /// The Claude tabs stay closed now, so a message continues the session itself, not a copy.
    /// Two writers at once would split it: mid-step, the message waits for the step to end, and
    /// after ten minutes of that it goes to a copy instead.
    private func waitUntilQuiet(_ need: NeedCard) async throws -> Bool {
        var waits = 0
        while let session = index.sessions[need.id], Self.midStep(session) {
            if waits >= 200 { Log.note("send: still busy after 10 min, sending to a copy"); return true }
            if waits == 0 {
                Log.note("send: waiting for the session to finish its step")
                state.card?.hint = "Sending when \(need.project) finishes this step…"
                overlay.showCard()
            }
            try await Task.sleep(for: .seconds(3))
            waits += 1
        }
        return false
    }

    nonisolated static func midStep(_ session: Session, now: Date = Date()) -> Bool {
        guard session.signal == .working, let updated = session.updatedAt else { return false }
        return now.timeIntervalSince1970 * 1000 - updated < 90_000
    }

    @discardableResult
    private func cancelPendingSend() -> Bool {
        guard state.card?.sending != nil else { return false }
        sending?.cancel()
        sending = nil
        state.card?.sending = nil
        state.card?.hint = Self.cancelled
        remember("assistant", Self.cancelled)
        overlay.showCard()
        phase(state.phase)
        Log.note("send cancelled")
        return true
    }

    private func cardAction(_ action: CardAction) {
        switch action {
        case .dependencies:
            state.card?.expanded.toggle()
            overlay.showCard()
        case .review(let need, let url):
            guard need.content.review == url, cardID == need.id else { return }
            openReview(url)
        case .open(let id):
            interrupt(keepSend: true)
            do { try openTask(id); settle() } catch { showAnswer(explain(error)) }
        case .focus(let need):
            interrupt(keepSend: true)
            if need.signal == .needsYou, let session = index.sessions[need.id] { askFor(session) } else { focus(need) }
            settle()
        case .saveKey(let need, let typed):
            saveKey(need, typed: typed)
        case .guide(let need):
            interrupt(keepSend: true)
            guide(need)
        case .link(let url):
            openReview(url)
        case .choose(let need, let option):
            interrupt(keepSend: true)
            if startSending(need, text: option) { settle() }
        case .cancel:
            cancelPendingSend()
            if !pushActive && work == nil {
                if calling { call.say("interrupt", [:]) }
                speaker.stop()
                settle()
            }
        case .close:
            interrupt()
            closeCard()
            settle()
        }
    }

    /// The pasted key goes straight into the project's env file. The agent hears only its name.
    private func saveKey(_ need: NeedCard, typed: String?) {
        guard let secret = need.reading?.secret, cardID == need.id else { return }
        guard let cwd = index.sessions[need.id].flatMap({ firstText($0.cwd) }) else {
            state.card?.hint = EnvFile.Problem.noProject.explanation
            overlay.showCard()
            return
        }
        let pasted = typed == nil
        let raw = typed ?? NSPasteboard.general.string(forType: .string) ?? ""
        Task { [weak self] in
            let result = await Task.detached(priority: .userInitiated) { () -> Result<EnvFile.Saved, EnvFile.Problem> in
                do {
                    let value = try EnvFile.clean(raw, fromClipboard: pasted)
                    return .success(try EnvFile.save(name: secret.name, value: value, file: secret.file, in: cwd))
                } catch { return .failure(error as? EnvFile.Problem ?? .write) }
            }.value
            guard let self, cardID == need.id else { return }
            switch result {
            case .success(let saved):
                Log.note("key: saved \(saved.name)" + (saved.ignoredNow ? ", added to .gitignore" : ""))
                state.card?.stored = saved.name
                state.card?.hint = nil
                overlay.showCard()
                remember("assistant", "[saved \(saved.name) in \(need.project)'s \(saved.file)]")
                startSending(need, text: EnvFile.message(saved))
            case .failure(let problem):
                Log.note("key: not saved (\(problem))")
                state.card?.hint = problem.explanation
                overlay.showCard()
            }
        }
    }

    /// They'll do it by hand: the computer agent opens what's needed and talks them through it.
    private func guide(_ need: NeedCard) {
        let reading = need.reading
        var request = "Guide me through this; I'll do it myself, don't do it for me. \(need.project)'s agent "
            + "is waiting for this: \(reading?.ask ?? need.ask)"
        if let steps = reading?.steps, !steps.isEmpty { request += " Steps: " + steps.joined(separator: " / ") + "." }
        if let link = reading?.link { request += " Start at \(link.absoluteString)" }
        if let secret = reading?.secret {
            request += " When I have the \(secret.name) value I'll paste it into Vesper's card myself: never read it out or type it."
        }
        compute(request)
    }

    // MARK: Instant actions

    private func loadAppNames() {
        Task.detached(priority: .utility) { [weak self] in
            let installed = MacTools.installedApps().filter { !Safety.blocked(bundleID: MacTools.bundleID(of: $0.value)) }
            var names = Set(installed.keys)
            names.formUnion(MacTools.aliases.keys)
            let found = names
            let terms = MacTools.recentApps(installed).map { $0.deletingPathExtension().lastPathComponent }
                .filter { $0.allSatisfy { $0.isLetter || $0.isNumber || $0 == " " } && $0.split(separator: " ").count <= 3 }
            await MainActor.run {
                guard let self else { return }
                self.appNames = found
                self.appTerms = terms
                // The Deepgram connection stays open from here on, so no turn waits ~1.4 s for it.
                self.input.keepWarm(credential: self.credentials.deepgram, projects: self.vocabulary)
            }
        }
    }

    /// What Deepgram is told to expect: the projects, the apps open now, then the apps used most recently.
    private var vocabulary: [String] {
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
            .compactMap(\.localizedName).filter { appNames.contains($0.lowercased()) }
        return index.projects + running + appTerms
    }

    private func fragmentJoined(_ words: String) -> String {
        guard let fragment, now - fragment.at < 4 else { return words }
        return fragment.text + " " + words
    }

    private func instantReading(_ text: String) -> Instant.Reading? {
        guard !Safety.requestsAppControl(text) else { return nil }
        return Instant.read(text, projects: index.projects, apps: appNames)
    }

    /// The words to hand the computer agent without asking the planner. The agent (Sonnet)
    /// understands any wording; only talk about the Claude sessions and the card goes to the planner.
    private func directComputer(_ text: String, log: Bool = true) -> (request: String, steering: Bool)? {
        guard ComputerAgent.Configuration() != nil, !Safety.requestsAppControl(text) else { return nil }
        // It asked them something a moment ago ("bhej doon?"): "haan" is for the agent.
        let asked = lastComputer.map { $0.reply.contains("?") && now - $0.at < 120 } ?? false
        let steering = (computing != nil || asked) && Instant.steersComputer(text, projects: index.projects)
        let command = VoiceCommand.interpret(text, sessionID: nil, projects: index.projects)
        let aboutCard = state.card != nil && Instant.pointsAtSomething(text)
        guard steering || (command == .question && !aboutCard
                           && !Instant.aboutSessions(text, projects: index.projects)) else { return nil }
        if log { Log.note("route: computer directly (\(steering ? "steering" : "not about sessions"))") }
        guard case .app(let name)? = instantDone?.action else { return (text, steering) }
        return ("(Vesper already opened \(name).) \(text)", steering)
    }

    /// True when the turn is over: done, answered, or cancelled. False hands it to the agent.
    private func reflex(_ text: String) async -> Bool {
        guard let agent = ComputerAgent.Configuration() else { return false }
        let opened = openedApp
        let asked = now
        var reply: String?
        var started = "now"
        if let early, Reflex.sameWords(early.text, text), early.opened == opened {
            self.early = nil
            reply = await early.reply.value
            if reply != nil { started = "early" }
        }
        self.early = nil
        if reply == nil {
            do {
                reply = try await Reflex.brain.ask(Reflex.request(text, opened: opened), path: agent.claude, model: agent.model)
            } catch {
                if Task.isCancelled { return true }
                Log.note("reflex: unavailable, the agent takes it")
                return false
            }
        }
        guard let reply else { return false }
        guard !Task.isCancelled else { return true }
        guard let outcome = Reflex.decode(reply) else { return false }
        let ms = "\(Int((now - asked) * 1000)) ms after the final words, started \(started)"
        switch outcome {
        case .agent:
            Log.note("reflex: the agent's job (\(ms))")
            return false
        case .say(let words):
            Log.note("reflex: answered (\(ms))")
            timing?.brain = "reflex"
            timing?.planned = now
            remember("assistant", words)
            respond(words)
            return true
        case .act(let steps, let say):
            guard Reflex.safe(steps) else {
                Log.note("reflex: needs care, the agent takes it")
                return false
            }
            Log.note("reflex: \(steps.isEmpty ? "nothing for Vesper" : Reflex.kinds(steps)) (\(ms))")
            observe?("REFLEX: " + (steps.isEmpty ? "nothing" : Reflex.describe(steps)))
            timing?.brain = "reflex"
            timing?.planned = now
            do {
                try await Reflex.run(steps, hands: hands)
            } catch {
                if Task.isCancelled { return true }
                Log.note("reflex: a step failed, the agent takes it")
                return false
            }
            if !steps.isEmpty { remember("assistant", "[did: \(Reflex.describe(steps))]") }
            if !say.isEmpty { remember("assistant", say) }
            respond(say)
            return true
        }
    }

    private func fire(_ action: Instant) {
        var sessionID: String?
        switch action {
        case .task(let project):
            guard let need = need(for: project) else { return }
            focus(need)
            sessionID = need.id
        case .open(let project):
            guard let need = need(for: project), (try? openTask(need.id)) != nil else { return }
            sessionID = need.id
        case .pending:
            showQueue()
        case .dashboard:
            dashboard.home()
        case .app(let name):
            Task { [hands] in
                do { _ = try await hands.openApp(name) } catch { Log.note("instant open failed: \(name)") }
            }
        }
        instantDone = (action, sessionID)
        Log.note("instant: \(action)")
        observe?("INSTANT: \(action)")
    }

    // MARK: The computer agent

    private var computerStatus: String? {
        if let computerTask, computing != nil { return "busy with: \(computerTask)" }
        if let last = lastComputer, now - last.at < 600 { return "idle; last did: \(last.task) → \(last.reply.prefix(200))" }
        return nil
    }

    /// Hands a request to the computer agent. A request while one runs steers it:
    /// the agent interrupts itself and follows the newest words.
    private func compute(_ request: String) {
        guard let configuration = ComputerAgent.Configuration() else {
            notice("Claude CLI nahi mila, computer ka kaam nahi ho sakta.")
            return
        }
        var request = request
        if let need = state.card?.asking.flatMap({ _ in state.card?.needs.first }), !request.contains(need.project) {
            request = "(On screen: \(need.project)'s agent is waiting for this: \(need.reading?.ask ?? need.ask)) " + request
        }
        computeID &+= 1
        let id = computeID
        computing?.cancel()
        computerTask = request
        heldReply = nil
        Log.note("computer: \(request.prefix(160))")
        observe?("COMPUTER: " + request)
        computing = Task { [weak self] in
            await ComputerAgent.shared.warm(configuration)
            do {
                let reply = try await ComputerAgent.shared.run(request) { step in
                    Task { @MainActor in self?.computerStepped(step, id: id) }
                }
                self?.computed(reply, request: request, id: id)
            } catch is CancellationError {
            } catch {
                self?.computeFailed(error, request: request, id: id)
            }
        }
        computerStepped("Working", id: id)
    }

    private func computerStepped(_ step: String, id: Int) {
        guard id == computeID, computing != nil else { return }
        // The step is for logs only: the pill just says "Working".
        observe?("  step: " + step)
        Log.note("computer step: \(step)")
        overlay.present()
        if !pushActive, work == nil, state.phase != .speaking { phase(.working) }
    }

    private func computed(_ reply: String, request: String, id: Int) {
        guard id == computeID else { return }
        computing = nil
        computerTask = nil
        lastComputer = (request, reply, now)
        observe?("COMPUTER DONE")
        remember("assistant", "[computer did: \(request.prefix(160))] \(reply)")
        Log.note("computer done")
        // Done or not meant for her: nothing to say, the screen already shows it.
        let marker = reply.uppercased().filter(\.isLetter)
        if marker == "DONE" || marker == "SKIP" {
            if !pushActive && work == nil { settle() }
            return
        }
        deliver(reply)
    }

    private func computeFailed(_ error: Error, request: String, id: Int) {
        guard id == computeID else { return }
        computing = nil
        computerTask = nil
        observe?("COMPUTER FAILED: \(error)")
        let text = switch error {
        case ComputerAgent.Failure.timedOut: "बहुत time लग रहा था, इसलिए रोक दिया।"
        case ComputerAgent.Failure.unavailable: "Claude अभी चल नहीं पाया, फिर से बोलो।"
        default: "वो काम पूरा नहीं हो पाया।"
        }
        Log.note("computer failed: \(error)")
        remember("assistant", "[computer failed: \(request.prefix(160))] \(text)")
        deliver(text)
    }

    /// The agent's answer never talks over you or over another reply.
    private func deliver(_ reply: String) {
        if pushActive || work != nil || paused != nil { heldReply = reply; return }
        speakComputer(reply)
    }

    private func speakComputer(_ reply: String) {
        guard let words = firstText(reply) else { settle(); return }
        if state.quiet { notice(words); settle(); return }
        timing = nil
        respond(words)
    }

    @discardableResult
    private func stopComputer() -> Bool {
        guard computing != nil else { return false }
        computeID &+= 1
        computing?.cancel()
        computing = nil
        computerTask = nil
        heldReply = nil
        observe?("COMPUTER STOPPED")
        Task { await ComputerAgent.shared.stop() }
        remember("assistant", "[computer stopped by the user]")
        Log.note("computer stopped")
        return true
    }

    /// WhatsApp or Telegram in front: the agent stops before it can type or click into it.
    private func activated(_ bundleID: String) {
        guard Safety.blocked(bundleID: bundleID), computing != nil else { return }
        stopComputer()
        Log.note("computer stopped: a blocked app came to the front")
        notice("WhatsApp ya Telegram saamne aaya, isliye computer ka kaam rok diya.")
    }

    // MARK: The voice call

    private func startCall() {
        Log.note("conversation on the voice call")
        calling = true
        callReady = false
        handedOver = false
        firstWords = nil
        botTalking = false
        call.start(mic: false)
        restartCallIdle()
    }

    private func endCall() {
        Log.note("voice call over")
        calling = false
        callReady = false
        botTalking = false
        callIdle?.cancel()
        thinkingTimeout?.cancel()
        call.stop()
    }

    /// Before the call is up the app hears the first sentence ("Vesper, kya pending
    /// hai") itself. Nothing is shown: the user asked for no words on screen.
    private func firstSentence(_ update: Transcript) {
        guard update.final, !handedOver else { return }
        if VoiceCommand.isSleep(update.text) { goToSleep(); return }
        firstWords = [firstWords, update.text].compactMap { $0 }.joined(separator: " ")
        Log.note("first sentence heard before the call was up")
        handOver()
    }

    /// The call takes the mic once it is ready and no sentence is half said.
    private func handOver() {
        guard calling, callReady, !handedOver, !input.midSentence else { return }
        handedOver = true
        input.stop()
        call.mic(true)
        if let words = firstWords {
            heard(Transcript(text: words, final: true, named: true))
        } else {
            phase(.listening)
        }
        firstWords = nil
        Log.note("mic handed to the voice call")
    }

    private func callEvent(_ event: VoiceCall.Event) {
        guard calling else { return }
        switch event {
        case .ready:
            Log.note("voice call ready")
            callReady = true
            handOver()
        case .userSpeaking(let speaking):
            restartCallIdle()
            if speaking {
                if botTalking || work != nil || state.card?.sending != nil { swallowHalt = true }
                prefetch()
                interrupt()
                phase(.listening)
            } else if !botTalking {
                releasedAt = now
                phase(.thinking)
                expectAnswer()
            }
        case .botSpeaking(let speaking):
            botTalking = speaking
            thinkingTimeout?.cancel()
            if speaking { firstAudio() }
            if work == nil { phase(speaking ? .speaking : .listening) }
        case .heard(let text, _):
            restartCallIdle()
            interim(text)
            if VoiceCommand.isHalt(text) { call.say("interrupt", [:]); cancelPendingSend() }
        case .action(let data):
            if data["action"] == "turn", let text = firstText(data["text"]) {
                heard(Transcript(text: WakeWord.removingName(text), final: true, named: WakeWord.matches(text)))
            } else if data["action"] == "show_pending" {
                showQueue()
            }
        case .ended(let problem):
            endCall()
            guard state.session else { return }
            goToSleep(notice: problem ?? "Sleeping. Say “Vesper” when you need me.")
        }
    }

    /// The orb says "Thinking" only while an answer is on its way.
    private func expectAnswer() {
        thinkingTimeout?.cancel()
        thinkingTimeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            guard let self, calling, state.phase == .thinking else { return }
            if work == nil { phase(.listening) }
        }
    }

    /// Five quiet minutes end the call, as they end the app's own conversation.
    private func restartCallIdle() {
        callIdle?.cancel()
        callIdle = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(300)) } catch { return }
            guard let self, calling else { return }
            goToSleep(notice: VoiceIssue.idle.message)
        }
    }

    // MARK: Follow-ups, failures, status

    /// Keep listening a while so a follow-up needs no wake word, then fade away.
    private func lingerForFollowUp(seconds: Double = Conversation.followUpSeconds) {
        phase(.idle)
        state.lingering = true
        input.monitor(wake: wakeEnabled, followUp: true)
        linger?.cancel()
        linger = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, state.lingering, state.card?.sending == nil else { return }
            rest()
        }
    }

    private func failed(_ issue: VoiceIssue) {
        Log.note("failed \(issue)")
        if pushActive {
            cancelPush()
            if issue != .timeout { notice(issue.message) }
            return
        }
        if state.session {
            switch issue {
            case .timeout: goToSleep(notice: nil, keepCard: true) // Woken by mistake: nothing was said.
            case .recognition where reconnect():
                Log.note("conversation: reconnecting")
                input.listen(.manual, credential: credentials.deepgram, projects: vocabulary, continuous: true)
            default: goToSleep(notice: issue.message)
            }
            return
        }
        interrupt()
        if state.card != nil { // A follow-up that came to nothing: keep the card.
            settle()
            if issue != .timeout { notice(issue.message) }
            return
        }
        if issue == .timeout {
            rest() // Woken by mistake: fade away silently.
            return
        }
        rest()
        notice(issue.message)
    }

    /// A dropped stream comes back, twice a minute at most.
    private func reconnect() -> Bool {
        reconnects = reconnects.filter { now - $0 < 60 } + [now]
        return reconnects.count <= 2
    }

    private func phase(_ next: Phase) {
        if next != state.phase {
            Log.note("phase \(state.phase) -> \(next)")
            dashboard.live(.init(phase: next.rawValue.lowercased()))
        }
        state.phase = next
        // Esc is taken from every app while registered, so a long conversation only
        // holds it while there is something to stop.
        let escape = pushActive || state.card?.sending != nil || next == .speaking
            || next == .thinking || next == .working || (!state.session && next == .listening)
        _ = keys.enableEscape(escape)
    }

    /// Picked from the menu: one line in the new voice, so they hear it straight away.
    func previewVoice() {
        guard state.phase == .idle, !calling else { return }
        respond("ठीक है, अब मैं इस आवाज़ में बोलूँगा।", force: true)
    }

    private func notice(_ text: String) {
        observe?("NOTICE: " + text)
        hideNotice?.cancel()
        state.hint = text
        overlay.present()
        hideNotice = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            guard let self else { return }
            state.hint = ""
            if state.phase == .idle { overlay.hide() }
        }
    }

    private func explain(_ error: Error) -> String {
        (error as? ServiceError ?? .unavailable).explanation
    }

    private func remember(_ role: String, _ text: String) {
        lines.append(.init(role: role, text: HistoryStore.clean(text), at: Date().timeIntervalSince1970))
        lines = Array(lines.suffix(HistoryStore.limit))
        store.save(lines)
    }

    // MARK: Session feed and proactive cards

    private func receive(_ event: FeedEvent) {
        switch event {
        case .connection(let connected):
            state.connected = connected
        case .attention(let note):
            queue(BriefingItem(session: note.sessionId.flatMap { index.sessions[$0] }, note: note))
        case .sessions(let sessions, let full):
            indexUpdated = now
            let changed = index.merge(sessions, full: full)
            if let id = cardID, state.card?.mode == .overview, let session = index.sessions[id],
               state.card?.needs.first?.updatedAt != session.updatedAt {
                details.prefetch(session)
                updateCard(id)
            }
            // No announcement at launch; the first snapshot is only the baseline.
            if batch.startup(sessions, full: full, now: now, canSpeak: !busy) != nil { return }
            for session in sessions where !session.signal.warrantsBriefing { batch.remove(session.id) }
            for session in changed { queue(BriefingItem(session: session)) }
        }
    }

    private func queue(_ item: BriefingItem) {
        batch.add(item, now: now)
        guard let deadline = batch.deadline else { return }
        briefing?.cancel()
        briefing = Task { [weak self] in
            guard let self else { return }
            do { try await Task.sleep(for: .seconds(max(0, deadline - now))) } catch { return }
            while busy { // Never cut into a turn or an open card; wait for it to end.
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
            guard let story = batch.take(now: now, canSpeak: true) else { return }
            brief(story)
        }
    }

    /// Something changed while you were busy elsewhere: a small card slides in.
    private func brief(_ story: Story) {
        guard !story.text.isEmpty else { return }
        remember("assistant", story.text)
        conversation.remember(story.text, ids: story.sessionIDs)
        let sessions = story.sessionIDs.compactMap { index.sessions[$0] }
        for session in sessions where session.signal == .needsYou { read(session) }
        let needs = sessions.map(NeedCard.init)
        guard !needs.isEmpty else { return }
        present(VesperCard(mode: .peek, needs: Array(needs.prefix(4))))
        // An update nobody asked for doesn't open the mic: talk heard then wasn't meant for Vesper.
        if state.session { settle() } else { fadeCard() }
    }
}
