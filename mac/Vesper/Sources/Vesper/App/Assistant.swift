import AppKit

/// Latency measured at key-up, transcript delivery, plan completion and playback start.
private struct TurnTiming {
    let released: TimeInterval
    let words: TimeInterval
    var planned: TimeInterval?
    var brain: String
    /// When their voice stopped (Silero), so the wait for the end of the turn is counted too.
    var spoke: TimeInterval?

    func log(audio: TimeInterval?) {
        guard let planned else { return }
        func ms(_ value: Double) -> Int { max(0, Int(value * 1000)) }
        let last = audio.map { "\(ms($0 - planned)) ms" } ?? "none"
        // What they feel: from the end of their voice to the first sound, or to the action.
        let felt = spoke.map { ", voice end→\(audio == nil ? "action" : "first sound") \(ms((audio ?? planned) - $0)) ms" } ?? ""
        Log.note("turn: release→words \(ms(words - released)) ms, words→plan \(ms(planned - words)) ms (\(brain)), plan→first audio \(last)\(felt)")
    }
}

/// Both input modes share one planner, one speaker at a time and one visible send countdown.
@MainActor
final class Assistant {
    let state = OrbState()
    private let background = BackgroundWork()
    lazy var overlay = Overlay(state: state, work: background)

    public var openWorkID: String? { background.openID }

    @discardableResult
    public func openWork(matching project: String) -> Bool {
        background.openWork(matching: project, prepare: prepareWork)
    }

    private func prepareWork(_ item: WorkItem) -> Bool {
        if item.kind == .need && (state.card?.sending != nil || index.sessions[item.source] == nil) { return false }
        if openWorkID != nil { closeWork() }
        if item.kind == .need, let session = index.sessions[item.source] {
            if state.card?.mode == .queue || state.card?.visibleNeeds.contains(where: { $0.id == item.source }) != true {
                present(VesperCard(mode: .overview, needs: [enriched(session)]))
                read(session)
            }
        }
        return true
    }

    public func closeWork() {
        guard let id = openWorkID else { background.foldAnswers(); return }
        if let item = background.item(id), item.kind == .need {
            if state.card?.sending != nil { background.openCard(id); return }
            if (state.card?.needs.count ?? 0) > 1 { cardAction(.dismiss(item.source)) }
            else { overlay.hideCard() }
        }
        if background.openID == id { background.fold(id) }
    }

    private let input = VoiceInput()
    private let credentials = VoiceCredentials()
    private lazy var speaker = Speaker(credentials: credentials)
    private let keys = HotKeys()
    private let dashboard = Dashboard()
    /// The big Liquid Glass screen with every agent, Claude Code and Codex, and Vesper's verdicts.
    private let stage = StageController()
    private var codexTiles: [StageTile] = []
    private var codexFetched: TimeInterval = -.infinity
    /// Verdicts asked for by voice: each is said aloud when it lands.
    private var reviewAsked: Set<String> = []
    private var codexSending: Task<Void, Never>?
    /// The words Vesper is saying now.
    private var replying: String?
    /// The reply, paused because the user started talking over it (see `talkedOver`).
    private var paused: (words: String, at: TimeInterval)?
    private var pausedWait: Task<Void, Never>?
    /// The sound over the reply came on the speakers, where it can't be told from Vesper's own
    /// echo: she talks on, unchanged, while Deepgram listens for the user's words.
    private var suspect = false
    /// Questions out to read-only copies of sessions ("X se pooch"), one per session.
    private var asking: [String: Task<Void, Never>] = [:]
    /// Words over the reply on the speakers wait for the voice print: her own voice coming back
    /// misheard ("config बनाओ" as "coffee बनाऊं") had stopped her and been answered as a request.
    private var overOnset: TimeInterval = 0
    private var overIsUser = false
    private var overCheck: Task<Void, Never>?
    private var overLatest: Transcript?
    /// Clears their words from under the orb a moment after they finish.
    private var liveFade: Task<Void, Never>?
    /// When M twice last closed the mic: a sentence finishing just then is still answered.
    private var micClosedAt: TimeInterval?
    /// When words last came back while the reply was paused or suspected.
    private var heardOverAt: TimeInterval?
    /// When the user's own words last cut a reply short: a "ruko" then is meant for everything.
    private var talkedOverAt: TimeInterval?
    private var feed: Task<Void, Never>?
    private var work: Task<Void, Never>?
    private var hideNotice: Task<Void, Never>?
    private var briefing: Task<Void, Never>?
    private var linger: Task<Void, Never>?
    private var sending: Task<Void, Never>?
    /// The computer agent's messages to other sessions in the countdown on screen. Sent together,
    /// decided together.
    private var peerKeys: [String] = []
    private var brain = Brain.Configuration()
    var activeBrain: Brain.Choice { brain.selection.active }
    var fnEnabled: Bool { keys.fnEnabled }
    private var pushActive = false
    /// Fn went down over a text field: this push types its words there (see Dictation).
    private var dictation: DictationTarget?
    private var dictationRetry: Task<Void, Never>?
    private var releasedAt: TimeInterval?
    private var timing: TurnTiming?
    private let details = DetailCache()
    private var sent: [String: [SentMessage]] = [:]
    private var indexUpdated: TimeInterval = -.infinity
    private var refreshing: Task<Void, Never>?
    private var batch = BriefingBatcher()
    private var index = SessionIndex()
    // The conversation, saved on this Mac so a restart within the hour keeps the thread.
    private var store = HistoryStore.standard
    /// `Vesper --turn` reads what happens through this.
    var observe: ((String) -> Void)?
    var idle: Bool { work == nil && computing == nil }
    private var lines: [HistoryStore.Line] = []
    private var history: [Message] {
        lines.map { Message(role: $0.role, text: ($0.seen.map { "(looking at \($0)) " } ?? "") + $0.text) }
    }
    /// The screen as they saw it: `speakingLook` while the words are still coming, `turnLook` for
    /// the turn being handled. Taken as they start speaking, before Vesper moves anything.
    private var speakingLook: ScreenLook?
    private var turnLook: ScreenLook?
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
    /// When the talk was last about an agent session (shown, asked about, sent to): unnamed
    /// follow-ups soon after ("aur ye bhi bolo", "bol ki kaam kar raha hai") are for the planner.
    private var sessionThreadAt: TimeInterval?
    private var heldWorkID: String?
    private var heldReply: String? {
        didSet {
            if let heldWorkID { background.retire(heldWorkID) }
            heldWorkID = nil
        }
    }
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
    /// Words whose early reply is a finished plan: VoiceInput ends the turn on a short quiet for them.
    private var earlyReady: String?
    /// One word ended by a pause ("Calculator… khol"): joined to the next words if they come soon.
    /// Words that came to nothing (one word, half a sentence, a pause mid-command), read again
    /// with the next words: "agent player ki" + "window pe le chal".
    private var fragment: (text: String, at: TimeInterval)?
    static let fragmentSeconds: TimeInterval = 10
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
        ScreenContext.core = { [weak self] in await self?.dashboard.describe() }
        DayTracker.shared.start()
        details.onUpdate = { [weak self] in self?.updateCard($0) }
        keys.onFn = { [weak self] in self?.fn($0) }
        overlay.toggle = { [weak self] in self?.toggle() }
        overlay.onCard = { [weak self] in self?.cardAction($0) }
        overlay.onOpen = { [weak self] id in
            guard let self else { return }
            background.open(id, prepare: prepareWork)
        }
        overlay.onClose = { [weak self] in self?.closeWork() }
        overlay.onStage = { [weak self] in self?.stageAction($0) }
        overlay.onStop = { [weak self] in
            guard let self, stopComputer() else { return }
            if !pushActive && work == nil && state.phase == .working { settle() }
        }
        keys.onEscape = { [weak self] in self?.closeWork() }
        stage.onVerdictFailure = { [weak self] in self?.background.finish("review:" + $0, failed: true) }
        keys.toggle = { [weak self] in self?.toggle() }
        keys.stop = { [weak self] in self?.stop() }
        keys.toggleMic = { [weak self] in self?.toggleMic() }
        stage.onVerdict = { [weak self] in self?.verdictArrived($0, $1) }
        stage.onAction = { [weak self] in self?.stageAction($0) }
        refreshCodex()
        _ = keys.install() // ⌃⌥Space, a quiet backup. Voice is the primary way in.
        keys.installDoubleOption() // ⌥ ⌥ opens Vesper.
        dashboard.onError = { [weak self] in self?.showAnswer($0) }

        input.onSummon = { [weak self] in self?.summoned($0) }
        BargeIn.shared.onTalk { [weak self] in self?.summoned(.bargeIn($0)) }
        input.onTranscript = { [weak self] in self?.transcript($0) }
        input.onPause = { [weak self] words in
            guard let self, state.session, input.conversing else { return }
            startEarly(fragmentJoined(words))
        }
        input.planReady = { [weak self] words in
            guard let self, let ready = earlyReady else { return false }
            return Reflex.sameWords(ready, fragmentJoined(words))
        }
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
        PeerSend.clear()
        let agent = ComputerAgent.Configuration()
        // The computer agent talks with the user's other sessions: each message gets the same
        // four-second cancel as any send, and what a session tells it reaches the user.
        let peerSend: @Sendable (String, String, String) -> Void = { key, to, text in
            Task { @MainActor [weak self] in self?.confirmPeerSend(key: key, to: to, text: text) }
        }
        let incoming: @Sendable (String) -> Void = { text in
            Task { @MainActor [weak self] in self?.peerMessage(text) }
        }
        Task {
            await ComputerAgent.shared.setHandlers(peerSend: peerSend, incoming: incoming)
            if let agent { await ComputerAgent.shared.warm(agent) }
        }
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
        refreshing?.cancel()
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
        ScreenContext.core = { [weak self] in await self?.dashboard.describe() }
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
        lookAtScreen()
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
        if spoken {
            let reply = brain.selection.missingKey ? "API key नहीं है, Max पे हूँ।"
                : activeBrain == .api ? "ठीक है, API पे हूँ।" : "ठीक है, Max पे हूँ।"
            respond(reply, force: true)
        } else if !pushActive, state.session || state.phase != .idle || state.card != nil {
            settle()
        }
    }

    var micOff: Bool { input.micOff }

    /// M twice (or the menu): the mic goes off. What they already said is still answered, and a
    /// reply or a job running now finishes, but nothing new is heard: no wake word, no
    /// conversation, no talking over. M twice again or ⌥⌥ turns it on; holding Fn always works.
    func toggleMic() {
        if input.micOff {
            Log.note("mic: on")
            input.turnMicOn()
            if !busy { rest() } // the wake word listens again
            notice("Mic चालू।")
            return
        }
        Log.note("mic: off")
        linger?.cancel()
        state.lingering = false
        askOnSummon?.cancel()
        notice("Mic बंद। M दो बार दबाओ तो फिर चालू।")
        input.turnMicOff { [weak self] in
            guard let self else { return }
            // The conversation is over; the turn they just finished goes on to its answer.
            micClosedAt = now
            if state.session {
                sessionEnded = now
                state.session = false
                sent.removeAll()
            }
            if state.phase == .listening && work == nil && computing == nil {
                phase(.idle)
                if state.hint.isEmpty { overlay.hide() }
            }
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
        interrupt(keepSend: true)
        settle()
    }

    // MARK: Turn flow

    func toggle() {
        if pushActive { cancelPush() }
        else if state.session {
            Log.note("conversation: ended by the shortcut")
            goToSleep()
        } else { begin(.manual) }
    }

    func stop() {
        if pushActive {
            cancelPendingSend()
            cancelPush()
            return
        }
        if stopCurrent() { return }
        if state.session { Log.note("conversation: ended by the stop key") }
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
            // Read the focused field first, before anything here can move focus.
            let focus = DictationAX.capture()
            startDictation(focus.target)
            if focus.target == nil { lookAtScreen(fresh: true) }
            interrupt(keepSend: true)
            instant.reset()
            instantDone = nil
            pushActive = true
            turnSource = .push(time)
            phase(.listening)
            overlay.present()
            input.listen(.push(time), credential: credentials.deepgram, projects: vocabulary)
            if dictation == nil { prefetch() }
            // An editor that only now built its accessibility tree shows the field a moment later.
            if focus.retry { retryDictation(press: time) }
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
        startDictation(nil)
        releasedAt = nil
        input.discardPush()
        if state.session { resumeConversation() }
        settle()
    }

    private func resumeConversation() {
        guard state.session else { return }
        input.listen(.manual, credential: credentials.deepgram, projects: vocabulary,
                     continuous: true, resuming: true)
        input.expect()
    }

    // MARK: Dictation

    private func startDictation(_ target: DictationTarget?) {
        dictationRetry?.cancel()
        dictationRetry = nil
        dictation = target
        state.typingInto = target?.app
    }

    private func retryDictation(press: TimeInterval) {
        dictationRetry = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            guard let self, pushActive, dictation == nil, case .push(let time) = turnSource, time == press,
                  let target = DictationAX.capture().target else { return }
            startDictation(target)
            Log.note("dictation: field found after asking \(target.app) for its accessibility tree")
        }
    }

    /// The words go into the field Fn was pressed over, or onto the clipboard if another app
    /// came forward meanwhile. Nothing is spoken and the brain isn't asked.
    private func type(_ text: String, into target: DictationTarget) {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let before = front == target.pid ? DictationAX.characterBeforeCaret(in: target.element) : nil
        state.clearCaptions()
        switch Dictation.outcome(text, before: before, targetPID: target.pid, frontPID: front) {
        case .paste(let words):
            Paste.type(words)
            Log.note("dictation: \(words.count) chars into \(target.app)")
        case .copy(let words):
            Paste.copy(words)
            Log.note("dictation: \(words.count) chars copied, \(target.app) is no longer in front")
            notice("Copied — paste with ⌘V")
        }
        settle()
    }

    private func begin(_ source: Summon) {
        if input.micOff {
            // ⌥⌥ is asking to talk: the mic comes back on. Nothing else opens it.
            guard case .manual = source else { return }
            Log.note("mic: on (⌥⌥)")
            input.turnMicOn()
        }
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
    private func askFor(_ session: Session, stack: VesperCard? = nil) {
        let weekAgo = Date().timeIntervalSince1970 * 1000 - 7 * 86_400_000
        toldNeeds = toldNeeds.filter { $0.value > weekAgo }
        toldNeeds[session.id] = session.updatedAt ?? 0
        let reading = read(session)
        if var stack {
            stack.mode = .overview
            stack.focusedID = session.id
            present(stack)
        } else {
            focus(enriched(session))
        }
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
        guard session.signal == .needsYou else { return nil }
        if let entry = readings[session.id], entry.revision == session.updatedAt { return entry.task }
        let id = session.id, revision = session.updatedAt
        let project = firstText(session.projectName) ?? "Agent"
        let detail = details.prefetch(session)
        let previous = lastReading
        let task = Task { [weak self] () -> NeedReading? in
            _ = await previous?.value
            let started = ProcessInfo.processInfo.systemUptime
            guard let reading = await NeedReader.read(session, details: detail.value) else {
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

    private func goToSleep(notice text: String? = "Sleeping. Say “Vesper” when you need me.", keepCard: Bool = false) {
        interrupt()
        if keepCard, state.card != nil {
            finishSession()
            settle()
        } else { rest() }
        if let text { notice(text) }
    }

    private func finishSession() {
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
        suspect = false
        pausedWait?.cancel()
        work?.cancel()
        work = nil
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

    /// The user started talking while Vesper speaks, as in a real conversation: the sound
    /// pauses at once and Vesper listens. Their words end the reply and become
    /// the next turn; a cough, a "hmm" or nothing at all lets the reply go on. Work running in the
    /// background is not touched: only "ruko"/"stop" stops that.
    private func talkedOver(at onset: TimeInterval) {
        guard !pushActive, paused == nil, state.phase == .speaking, let words = replying else {
            // Words over a reply that has already ended: a mute left behind must not swallow them.
            if paused == nil, state.phase == .listening, input.isMuted {
                Log.note("barge-in: the reply had ended, listening again")
                input.unmute()
            }
            return
        }
        heardOverAt = nil
        // The rule: she never stops, not even for a moment, until a human voice is sure. On the
        // laptop speakers the sound can't prove it (Silero hears her own voice as a voice too), so
        // nothing changes, not her voice and not the screen, until Deepgram brings words: a stop
        // word or two of their own stop her (confirmTalkOver). With earbuds there is no echo, so
        // the sound alone is the user and the reply pauses at once.
        if !BargeIn.shared.echoQuiet, state.session, input.conversing {
            paused = (words, now)
            suspect = true
            overOnset = onset
            overIsUser = false
            overCheck?.cancel()
            overCheck = nil
            overLatest = nil
            Log.note("barge-in: a voice over the reply? she talks on while Deepgram listens for words")
            HeardLog.note("sound over the reply (speakers): she talks on, waiting for words")
            input.hearOver(words, since: onset)
            waitForWords(pausedAt: BargeIn.clock)
            return
        }
        speaker.hold()
        paused = (words, now)
        Log.note(String(format: "barge-in: the reply paused %.0f ms after the user began", max(0, BargeIn.clock - onset) * 1000))
        HeardLog.note("voice over the reply (earbuds): paused")
        if !(state.session && input.conversing) { begin(.bargeIn(onset)) }
        input.hearOver(words, since: onset)
        phase(.listening)
        waitForWords(pausedAt: BargeIn.clock)
    }

    /// While the reply is paused, Silero says how long to wait for Deepgram's words (about a second
    /// behind the voice). No voice after the pause: a false alarm, it goes on within 0.6 s. Voice that
    /// stopped a second ago without enough words: it goes on. Still talking: it waits, 5 s at most.
    private func waitForWords(pausedAt: TimeInterval) {
        pausedWait?.cancel()
        let began = now
        pausedWait = Task { [weak self] in
            while true {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                guard let self, paused != nil else { return }
                let waited = now - began
                if suspect {
                    // Words lag the voice by about a second; 2.5 s with none new means nobody spoke.
                    if now - (heardOverAt ?? began) >= 2.5 || waited >= 6 {
                        resumeReply(heardOverAt == nil ? "no words" : "too few words")
                        return
                    }
                    continue
                }
                let vad = VoiceActivity.shared
                guard vad.available else {
                    if waited >= 1.8, now - input.lastSpeech >= 0.4 || waited >= 3.8 { resumeReply("no words"); return }
                    continue
                }
                let last = vad.lastSpeech
                let quiet = BargeIn.clock - last
                if last < pausedAt + 0.15, waited >= 0.6 { resumeReply("no words"); return }
                if quiet >= 1.0 || waited >= 5 { resumeReply("too few words"); return }
            }
        }
    }

    /// Pipecat's min-words rule while the bot speaks, at two words: one stray word over a reply is
    /// a listener's noise, not a turn. A stop word anywhere ("ruko ruko", "bas bas"), or two words
    /// that aren't a "hmm" and aren't all the reply coming back through the mic, take the turn.
    /// (Three, Pipecat's usual value, let real interruptions like "haan bolo" or "ruko yaar" through
    /// to nothing: 9 of 11 talk-overs on 2026-12-17.)
    nonisolated static let wordsToTakeTurn = 2

    /// Why words said over a paused reply don't take the turn; nil when they do.
    nonisolated static func talkOverMiss(_ text: String, reply: String) -> String? {
        if VoiceCommand.isHalt(text) || VoiceInput.isInterruption(text, during: reply) { return nil }
        let real = text.split(whereSeparator: \.isWhitespace).map(Echo.key)
            .filter { !$0.isEmpty && !backchannel.contains($0) }
        if real.isEmpty { return "only a “hmm”" }
        // Their own words come as a run Vesper isn't saying. Her voice coming back misheard is one
        // odd word inside her own sentence ("दूसरा, 2 quiet check" for "दूसरा, too quiet check").
        let run = Echo.foreignRun(real.joined(separator: " "), spoken: reply)
        if run == 0 { return "only the reply's echo" }
        if run < wordsToTakeTurn { return real.count == 1 ? "one word" : "one word not in her reply" }
        return nil
    }

    /// Words heard while the reply is paused. Enough of their own words stop it for good and go on
    /// as the next turn; fewer let it go on from where it paused. False drops the update: an
    /// interim may still grow into a sentence, so only a final one resumes the reply.
    private func confirmTalkOver(_ update: Transcript) -> Bool {
        guard let held = paused else { return true }
        heardOverAt = now
        if let miss = Self.talkOverMiss(update.text, reply: held.words) {
            if update.final {
                HeardLog.note("over the reply: \(update.text)  → \(miss), she goes on")
                resumeReply(miss)
            }
            return false
        }
        let halt = VoiceCommand.isHalt(update.text) || VoiceInput.isInterruption(update.text, during: held.words)
        if suspect, !halt, !BargeIn.shared.heardVoice(within: 2.5) {
            // Words, but no voice in the sound except hers: her own reply, misheard by Deepgram.
            if update.final {
                HeardLog.note("over the reply: \(update.text)  → no voice but hers, she goes on")
                resumeReply("only the reply's echo")
            }
            return false
        }
        if suspect, !halt, !overIsUser {
            // Whose voice: the latest words wait (~0.1 s) while the print hears the sound since it began.
            overLatest = update
            guard overCheck == nil else { return false }
            let onset = overOnset
            overCheck = Task { [weak self] in
                let score = await self?.input.voiceScore(since: onset)
                guard let self, !Task.isCancelled, paused != nil, suspect else { return }
                overCheck = nil
                if let score, score < VoiceLock.echoFloor {
                    HeardLog.note(String(format: "over the reply: %@  → her own voice (voice %.2f), she goes on", overLatest?.text ?? "", score))
                    resumeReply("only the reply's echo")
                    return
                }
                overIsUser = true
                if let latest = overLatest { overLatest = nil; heard(latest) }
            }
            return false
        }
        HeardLog.note("over the reply: \(update.text)  → she stops and listens")
        if suspect {
            suspect = false
            phase(.listening)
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
        overCheck?.cancel()
        overCheck = nil
        overLatest = nil
        if why == "no words" { BargeIn.shared.falseAlarm() }
        Log.note("barge-in: \(why), the reply goes on")
        if why == "no words" || why == "too few words" { HeardLog.note("over the reply: \(why), she goes on") }
        suspect = false
        phase(.speaking)
        if state.session && input.conversing { input.mute(during: held.words) }
        speaker.resume()
    }

    // MARK: Context gathered during recording

    private var cardID: String? {
        state.card?.focused?.id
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

    /// Their words as they come, under the orb. Never her own echo: while she speaks, only words
    /// that stopped her show. Words that never become a request fade after 2.5 s.
    private func showLive(_ update: Transcript) {
        guard OrbState.captionsOn, !update.final, state.phase != .speaking || paused != nil && !suspect,
              let words = firstText(update.text) else { return }
        state.hear(words, done: false)
        fadeHeard(after: 2.5)
    }

    /// Their words didn't seem meant for Vesper: they stay a moment, dimmed, with a quiet line
    /// saying so, so the orb never just sits on "Listening" as if nothing was heard.
    private func setAside() {
        guard OrbState.captionsOn, !state.heard.isEmpty else { return }
        state.aside = true
        overlay.present()
        fadeHeard(after: 3)
    }

    private func fadeHeard(after seconds: Double) {
        liveFade?.cancel()
        liveFade = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            self?.state.clearCaptions()
        }
    }

    private func interim(_ words: String) {
        heardAt = now
        // Typing into a field: "open chrome" is text, never an action.
        if pushActive && dictation != nil { return }
        lookAtScreen()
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
        // One call at a time, three per sentence: a call is never cancelled (that restarts Claude).
        guard !earlyBusy, earlyCount < 3, let direct = directComputer(text, log: false), !direct.steering else { return }
        let opened = openedApp
        let request = Reflex.request(text, opened: opened, earlier: conversationSoFar(before: text), speaking: true,
                                     screen: speakingLook?.snapshot?.brief)
        earlyBusy = true
        earlyCount += 1
        let reply = Task { [weak self] in
            let reply = try? await Reflex.early.ask(request, path: agent.claude, model: agent.model)
            self?.earlyBusy = false
            // A finished plan for these words: the turn needn't wait the full silence.
            if let reply, let outcome = Reflex.decode(reply), outcome != .wait, outcome != .act([], say: "") {
                self?.earlyReady = text
            }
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
        showLive(update)
        if pushActive && state.card?.sending != nil && VoiceCommand.isHalt(update.text) {
            cancelPendingSend()
        }
        if pushActive {
            guard update.final else { return }
            pushActive = false
            let target = dictation
            startDictation(nil)
            if state.session { resumeConversation() }
            else { input.monitor(wake: wakeEnabled, stopOnly: true) }
            guard let words = firstText(update.text) else { releasedAt = nil; settle(); return }
            if VoiceCommand.isHalt(words) {
                cancelPendingSend()
                if stopComputer() { notice("Theek hai, rok diya.") }
                settle()
                return
            }
            if let target {
                switch Dictation.route(words) {
                case .type(let text):
                    releasedAt = nil
                    type(text, into: target)
                    return
                case .command(let text):
                    // "Vesper, …" over a field: said to Vesper, not typed.
                    guard let command = firstText(text) else { releasedAt = nil; settle(); return }
                    startTurn(command, named: true, released: releasedAt, push: true)
                    return
                }
            }
            startTurn(words, named: true, released: releasedAt, push: true)
            return
        }
        if state.session && input.conversing { heard(update); return }
        // The mic went off as they finished a sentence: that sentence is still answered.
        let late = update.final && state.phase == .idle && !busy && (micClosedAt.map { now - $0 < 5 } ?? false)
        guard state.phase == .listening || late, update.final else { return }
        micClosedAt = nil
        if late { Log.note("mic off: the words said just before are still answered") }
        finishSession()
        if !late { input.monitor(wake: wakeEnabled) }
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
        if VoiceCommand.isSleep(text) {
            Log.note("conversation: ended by a sleep word")
            goToSleep()
            return
        }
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
                return
            }
            // Nothing to stop: "ruk", "wait", "bas" mid-thought, or the TV. Ending the
            // conversation here made Vesper deaf to the next command; "so ja" or "bye" ends it.
            Log.note("conversation: a stop word with nothing to stop, still listening")
            settle()
            return
        }
        swallowHalt = false
        // Words that cut a reply short are for Vesper, as much as words with her name.
        let talkedOver = talkedOverAt.map { now - $0 < 8 } ?? false
        talkedOverAt = nil
        var words = text, named = update.named || talkedOver
        if let previous = said, work != nil, state.phase == .thinking, VoiceCommand.brainChoice(text) == nil {
            words = previous + " " + text
            named = named || saidNamed
        }
        let lastVoice = input.lastSpeech
        let endpoint = lastVoice > 0 && now - lastVoice < 5 ? lastVoice : nil
        startTurn(words, named: named, released: releasedAt ?? endpoint)
    }

    private func startTurn(_ words: String, named: Bool, released: TimeInterval? = nil, push: Bool = false) {
        let arrived = now
        state.hear(words, done: true)
        fadeHeard(after: 3.5)
        interrupt(keepSend: push)
        // Kept if this utterance's interim words already opened something; reset if none came.
        if !push && instantStale {
            instant.reset()
            instantDone = nil
        }
        instantStale = true
        earlyCount = 0
        earlyReady = nil
        let words = push ? words : fragmentJoined(words)
        // The screen as they saw it while saying these words; a turn with none looks now.
        turnLook = speakingLook.flatMap { $0.age < 30 ? $0 : nil } ?? ScreenLook()
        speakingLook = nil
        if let early, !Reflex.sameWords(early.text, words) { self.early = nil }
        fragment = nil
        said = push ? nil : words
        saidNamed = named
        let id = turn
        timing = TurnTiming(released: released ?? arrived, words: arrived, brain: "local",
                            spoke: push ? nil : input.takeQuietAtEnd().map { arrived - $0 })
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
        let focused = card?.mode == .queue ? nil : card?.focused ?? last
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
                Log.note("dropped: one word, kept \(Int(Self.fragmentSeconds)) s to join the next words")
                keepFragment(text)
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
        if !stage.awaitingDecision, let direct = directComputer(text) {
            remember("user", text)
            if !direct.steering, await reflex(text, addressed: named) { return }
            guard !Task.isCancelled else { return }
            timing?.brain = "direct"
            timing?.planned = now
            compute(direct.request)
            respond("")
            return
        }
        // Local commands are instantaneous. Questions, including short project questions,
        // need the same context and spoken story as longer turns.
        // A verdict on the stage waiting for yes or no: the planner decides what "haan" means.
        let local = Self.quick(command, words: words) && !VoiceCommand.needsExplanation(text, command: command)
            && instantDone == nil && !stage.awaitingDecision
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
                background.deferReviews()
                stage.close()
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
    func openStage() { stage.show() }

    // MARK: The stage: verdicts, approve, send back

    /// The Codex sessions for the planner, refreshed in the background at most every 15 s.
    private func refreshCodex() {
        guard now - codexFetched > 15 else { return }
        codexFetched = now
        Task { [weak self] in
            guard let tiles = try? await StageAPI.list() else { return }
            self?.codexTiles = tiles.filter(\.isCodex)
        }
    }

    private func stageName(_ id: String) -> String {
        index.sessions[id]?.projectName ?? codexTiles.first { $0.id == id }?.project
            ?? stage.model.tiles.first { $0.id == id }?.project ?? "the agent"
    }

    private func review(_ id: String, spoken: Bool) {
        guard StageAPI.route(id) != nil else { return }
        background.review(id, project: stageName(id))
        if spoken { reviewAsked.insert(id) }
        Log.note("stage: review asked\(id.hasPrefix("codex:") ? " (codex)" : "")")
        Task { [weak self] in
            do { try await self?.stage.requestVerdict(id) } catch {
                self?.background.finish("review:" + id, failed: true)
                self?.reviewAsked.remove(id)
                self?.notice("Review शुरू नहीं हो पाया, Agent Player check करो।")
            }
        }
    }

    /// "X se pooch …": a read-only copy of that session answers in the background (SessionAsk) and
    /// Vesper says the answer when it comes, at the next free moment.
    private func askSession(_ id: String, question: String) {
        guard let session = index.sessions[id], let cwd = session.cwd, let agent = ComputerAgent.Configuration() else {
            notice("उस session से पूछ नहीं पाया।")
            return
        }
        let project = NeedCard(session: session).project
        let inPlace = SessionAsk.askInPlace(status: session.status, permission: session.permission != nil)
        Log.note("ask: \(inPlace ? "\(project) itself (idle)" : "a read-only copy of \(project) (it's busy)") is asked")
        let workID = background.ask(id, project: project, question: question, inPlace: inPlace)
        asking[id]?.cancel()
        asking[id] = Task { [weak self] in
            let started = ProcessInfo.processInfo.systemUptime
            let answer = try? await SessionAsk.ask(question, session: id, cwd: cwd, claude: agent.claude, inPlace: inPlace)
            guard let self, !Task.isCancelled else { return }
            asking[id] = nil
            Log.note("ask: \(project) answered in \(Int(ProcessInfo.processInfo.systemUptime - started)) s")
            guard let answer else {
                background.finish(workID, failed: true)
                deliver("\(project) से जवाब नहीं मिल पाया।")
                return
            }
            remember("assistant", "[asked \(project), id=\(id): \(question.prefix(200))] \(answer)")
            conversation.remember(answer, ids: [id])
            sessionThreadAt = now
            background.finish(workID, answer: answer, held: true)
            deliver("\(project): \(answer)", workID: workID)
        }
    }

    private func stageAction(_ action: StageAction) {
        switch action {
        case .close: stage.close()
        case .verdict(let id): review(id, spoken: true)
        case .approve(let id): decide(id, approve: true, note: "")
        case .redo(let id): decide(id, approve: false, note: "")
        }
    }

    /// The reviewer finished: say it, and remember it so "haan sahi hai" knows what it answers.
    private func verdictArrived(_ tile: StageTile, _ verdict: Verdict) {
        background.reviewed(tile.id, project: tile.project, verdict: verdict)
        let words = verdict.headline + " " + verdict.question
        remember("assistant", "[verdict on \(tile.project), id=\(tile.id): \(verdict.verdict)] \(words)")
        if !tile.isCodex { conversation.remember(words, ids: [tile.id]) }
        guard reviewAsked.remove(tile.id) != nil else { return }
        if !stage.isOpen { stage.show(focus: tile.id) } else { stage.focus(tile.id) }
        deliver(words)
    }

    /// Approve sends the verdict's approval note (nothing if the work is finished); send back
    /// sends its fix list. Either way the user's own words ride along, and nothing leaves
    /// before the four-second cancel.
    private func decide(_ id: String, approve: Bool, note: String) {
        guard StageAPI.route(id) != nil else { return }
        Task { [weak self] in
            guard let self else { return }
            let verdict = try? await StageAPI.detail(id).verdict
            var message = approve ? verdict?.approve_message ?? "" : verdict?.redo_message ?? ""
            if let extra = firstText(note) { message = message.isEmpty ? extra : message + "\n\nAlso: " + extra }
            if !approve && firstText(message) == nil {
                message = "That isn't right yet. Check your last change against what I asked, fix what's wrong, and verify it before you report back."
            }
            let project = stageName(id)
            remember("assistant", "[\(approve ? "approved" : "sent back") \(project), id=\(id)]")
            Log.note("stage: \(approve ? "approve" : "redo")\(firstText(message) == nil ? " (nothing to send)" : "")")
            if approve { try? await StageAPI.markReviewed(id) }
            let reviewID = "review:" + id
            @MainActor func decided() {
                guard background.item(reviewID)?.phase == .needsYou else { return }
                background.finish(reviewID, answer: approve ? "Approval requested" : "Revision requested")
                if openWorkID == reviewID { background.fold(reviewID) }
            }
            guard let text = firstText(message) else {
                decided()
                stage.decided(id, text: "Approved. It’s finished, nothing to send.", good: true)
                settle()
                return
            }
            if id.hasPrefix("codex:") {
                decided()
                sendToCodex(id, project: project, text: text, approve: approve)
            } else if let session = index.sessions[id] {
                if startSending(enriched(session), text: text) {
                    decided()
                    stage.decided(id, text: approve ? "Approved. Sending your OK to \(project)…" : "Sending it back to \(project) to redo…",
                                  good: approve)
                }
            }
        }
    }

    private func sendToCodex(_ id: String, project: String, text: String, approve: Bool) {
        codexSending?.cancel()
        notice("\(project) (Codex) को 4 seconds में भेज रहा हूँ। रोकना हो तो “ruko” बोलो।")
        stage.decided(id, text: "Sending to \(project) in 4 seconds… say “ruko” to cancel", good: approve)
        codexSending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            codexSending = nil
            do {
                try await StageAPI.sendToCodex(id, text: text)
                remember("assistant", "[sent to \(project) (Codex), id=\(id)] \(text.prefix(240))")
                stage.decided(id, text: approve ? "Approved. Codex is continuing." : "Sent back. Codex is redoing it.", good: approve)
            } catch {
                stage.decided(id, text: "Couldn’t reach Codex for \(project).", good: false)
            }
        }
    }

    // MARK: Orchestrating

    private func orchestrate(_ text: String, via route: Brain.Route, named: Bool) async throws {
        timing?.brain = activeBrain.rawValue
        let namedSubjects = index.subjects(text)
        let subjects = namedSubjects.isEmpty
            ? index.subjects("", cardID: cardID, lastID: conversation.sessionID) : namedSubjects
        async let context = details.load(subjects)
        let screen = await screen()
        let mac = await turnLook?.value(within: 0.6)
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
        refreshCodex()
        let request = Orchestrator.request(text, sessions: sessions, screen: screen,
                                           history: history, named: named, details: loaded, now: date,
                                           done: instantDone.map { $0.action.done($0.sessionID) },
                                           computer: computerStatus, codex: codexTiles, mac: mac?.detail)
        let result = try await Brain.plan(request, via: route)
        try Task.checkCancellation()
        timing?.planned = now
        guard result.actions.contains(where: { $0.kind != nil }) || firstText(result.say) != nil else {
            Log.note("plan: nothing to do (\(named ? "named" : "not named"), \(text.split(separator: " ").count) words), kept to join the next words")
            keepFragment(text)
            if !named { setAside() }
            if named {
                // Called by name: silence felt stuck. Ask what to do.
                let ask = "हाँ, बताइए क्या करना है?"
                remember("assistant", ask)
                respond(ask)
                return
            }
            settle()
            return
        }
        let plan = result.focused(on: namedSubjects).restricted(to: sessions, agents: Set(codexTiles.map(\.id)))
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
            case .openWindow?:
                if let need { try openWindow(need.id) }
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
            case .showWork?:
                let id = step.text.trimmingCharacters(in: .whitespaces)
                if background.item(id) != nil { background.open(id, prepare: prepareWork) }
                else if let name = firstText(step.text) { openWork(matching: name) }
            case .closeWork?:
                closeWork()
            case .dismiss?:
                closeWork()
                closeCard()
                background.deferReviews()
                stage.close()
            case .computer?:
                guard let request = firstText(step.text) else { continue }
                compute(request)
            case .reviewTask?:
                review(step.session_id, spoken: true)
            case .allow?:
                guard let session = index.sessions[step.session_id] else { continue }
                // What it really asks for, from its own hook, never the planner's retelling.
                guard let permission = session.permission else {
                    showAnswer("\(NeedCard(session: session).project) अभी permission नहीं माँग रहा।")
                    continue
                }
                startSending(enriched(session), text: permission, allow: true)
            case .approveTask?:
                decide(step.session_id, approve: true, note: step.text)
            case .redoTask?:
                decide(step.session_id, approve: false, note: step.text)
            case .showStage?:
                stage.show(focus: step.session_id.isEmpty ? nil : step.session_id)
            case .ask?:
                guard let question = firstText(step.text) else { continue }
                askSession(step.session_id, question: question)
            case .project?:
                guard let message = firstText(step.text) else { continue }
                if !(await startProjectSend(step.session_id, text: message)) { return }
            case .speak?, nil: break
            }
        }
        if let id = cardID { conversation.remember(reply, ids: [id]) }
        else if let id = plan.actions.first(where: { !$0.session_id.isEmpty })?.session_id {
            conversation.remember(reply, ids: [id])
        }
        if cardID != nil || plan.actions.contains(where: { !$0.session_id.isEmpty }) { sessionThreadAt = now }
        respond(reply, force: explicit)
    }

    private func openReview(_ url: URL) {
        guard Safety.allows(url), !DryRun.on else { return }
        NSWorkspace.shared.open(url)
    }

    /// What is on screen, so "isko", "it" and "there" mean something to the model.
    private func screen() async -> Orchestrator.Screen {
        var screen = Orchestrator.Screen()
        if let card = state.card {
            if card.mode == .queue {
                screen.card = "pending list: " + card.needs.enumerated()
                    .map { "\($0.offset + 1). \($0.element.project) (id=\($0.element.id))" }.joined(separator: ", ")
            } else if let need = card.focused {
                screen.card = "\(need.project)'s task (id=\(need.id))"
            }
        }
        if let route = await dashboard.route() {
            screen.dashboard = route.hasPrefix("#/s/") ? "task page id=\(route.dropFirst(4))" : "home, all tasks"
        }
        screen.stage = stage.describe
        screen.work = background.items.map {
            "- work=\($0.id) kind=\($0.kind.rawValue) project=\($0.project) status=\($0.status)"
                + (background.cards.contains($0.id) ? " (card on screen)" : "")
        }
        screen.panel = background.openID.flatMap(background.item).map { "\($0.project)'s \($0.kind.rawValue) (work=\($0.id))" }
        return screen
    }

    // MARK: Cards and playback

    private func present(_ card: VesperCard) {
        // A second Fn turn can change the subject while a send is still counting down.
        var card = card
        if let pending = state.card?.sending { card.sending = pending }
        if card.stored == nil, card.focused?.id == cardID { card.stored = state.card?.stored }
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
        linger?.cancel()
        state.lingering = false
        overlay.present()
        phase(.speaking)
        if state.session { input.mute(during: words) }
        else { input.monitor(wake: wakeEnabled, speaking: words) }
        replying = words
        HeardLog.note("VESPER says: \(words)")
        speaker.say(words, voice: voice, started: { [weak self] in self?.firstAudio() }) { [weak self] in
            guard let self else { return }
            replying = nil
            // She finished while waiting to hear if someone spoke over her: their words are a turn.
            if suspect {
                suspect = false
                paused = nil
                pausedWait?.cancel()
            }
            settle()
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
            input.unmute()
            // Vesper just answered or acted: a reply in the next few seconds needs no name.
            input.expect()
            phase(.listening)
            overlay.present()
            fadeCard()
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
                  state.card?.sending == nil, state.card?.awaitingKey != true else { return }
            state.lingering = false
            if let openWorkID, openWorkID.hasPrefix("need:") { return }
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
        guard let card = state.card, card.mode != .queue,
              let slot = card.needs.firstIndex(where: { $0.id == id }), let session = index.sessions[id] else { return }
        let need = enriched(session)
        guard card.needs[slot] != need else { return }
        state.card?.needs[slot] = need
        overlay.showCard()
    }

    private func focus(_ need: NeedCard) {
        guard let session = index.sessions[need.id] else { return }
        details.prefetch(session)
        read(session)
        conversation.remember("Ye raha \(need.project) ka kaam.", ids: [need.id])
        // Focusing a visible notification (including a key save or a send)
        // should not discard a sibling's unsaved secure field.
        if let stack = state.card, stack.mode != .queue, stack.needs.count > 1,
           let slot = stack.visibleNeeds.firstIndex(where: { $0.id == need.id }) {
            var needs = stack.needs
            needs[slot] = enriched(session)
            present(VesperCard(mode: .overview, needs: needs, focusedID: need.id))
        } else {
            present(VesperCard(mode: .overview, needs: [enriched(session)]))
        }
    }

    private var queueReply: String {
        state.card?.needs.isEmpty == true ? "अभी कुछ pending नहीं है।" : "ये रहे pending काम।"
    }

    private func showQueue() {
        present(VesperCard(mode: .queue, needs: pendingNeeds()))
    }

    /// What waits on the user, oldest ask first: the one waiting longest is looked at first.
    private func pendingNeeds() -> [NeedCard] {
        let cutoff = Date().timeIntervalSince1970 * 1000 - 3 * 86_400_000
        var seen = Set<String>()
        return index.sessions.values
            .filter { $0.signal == .needsYou && ($0.updatedAt ?? 0) > cutoff }
            .sorted { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) } // first come, first served
            .filter { seen.insert(firstText($0.projectName) ?? $0.id).inserted }
            .prefix(5)
            .map(NeedCard.init)
    }

    private func need(for project: String) -> NeedCard? {
        let sessions = index.sessions.values.filter { $0.projectName == project }
        let newest: (Session, Session) -> Bool = { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }
        return sessions.max(by: newest).map(enriched)
    }

    /// "Le chal", "take me there": Vesper's dashboard (Vesper Core) on that agent's work tree, with
    /// what it changed, the APIs and the step it's stuck on. Its own editor is `openWindow`.
    private func openTask(_ id: String) throws {
        if id.hasPrefix(NeedCard.projectPrefix) {
            guard let name = state.card?.needs.first(where: { $0.id == id })?.project.dropFirst() else { throw ServiceError.unknownProject }
            if DryRun.on { Log.note("dry run: would open the project's channel"); return }
            dashboard.show(channel: String(name))
            closeCard()
            return
        }
        guard let session = index.sessions[id] else { throw ServiceError.unknownProject }
        if DryRun.on { Log.note("dry run: would open the dashboard on the session"); return }
        try dashboard.show(id: id)
        details.prefetch(session)
        conversation.remember("Ye raha \(session.projectName ?? "") ka kaam.", ids: [id])
        // The dashboard shows the same need with its choices; a card over it would only cover it.
        closeCard()
        Log.note("open: the dashboard on the session")
    }

    /// "X ki window", "Devin mein khol": the window the session runs in (its editor, the Claude
    /// app or a terminal), brought to the front. The dashboard page only when no such window is open.
    private func openWindow(_ id: String) throws {
        guard let session = index.sessions[id] else { throw ServiceError.unknownProject }
        if DryRun.on { Log.note("dry run: would bring the session's window forward"); return }
        let project = session.projectName ?? ""
        if let outcome = SessionWindow.bringForward(project: project, cwd: session.cwd, entrypoint: session.entrypoint) {
            switch outcome {
            case .raised(let app): Log.note("open: the session's window in \(app)")
            case .opened(let app): Log.note("open: the session's folder in \(app)")
            }
            // The window is the answer; a card over it would only cover it.
            conversation.remember("Ye raha \(project) ka window.", ids: [id])
            closeCard()
            return
        }
        Log.note("open: no window for the session, the dashboard page")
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

    /// The four seconds to cancel, then the message goes into the session's own tab, typed into
    /// its box like the user would (LiveSession). `allow` presses Yes on its permission prompt
    /// instead. A session not open in an editor tab gets the message in the background.
    @discardableResult
    private func startSending(_ need: NeedCard, text: String, allow: Bool = false) -> Bool {
        guard index.sessions[need.id] != nil else { showAnswer(ServiceError.unknownProject.explanation); return false }
        guard !Safety.requestsAppControl(text) else { showAnswer(Safety.refusal); return false }
        guard state.card?.sending == nil else { showAnswer("A message is already counting down."); return false }
        if allow, Safety.risky(text) {
            // Voice alone never says yes to deleting, force-pushing or deploying.
            Log.note("allow: risky, left for the user to click")
            if let session = index.sessions[need.id], let window = SessionWindow.editorWindow(project: need.project, cwd: session.cwd) {
                SessionWindow.raise(window.1, of: window.0)
            }
            showAnswer("ये वाला risky है, इसे आप खुद देख के Yes दबाओ।")
            return false
        }
        linger?.cancel()
        focus(need)
        state.card?.sending = .init(need: need, text: allow ? "Yes · " + text : text, seconds: 4)
        overlay.showCard()
        _ = keys.enableEscape(true)
        sending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, state.card?.sending != nil else { return }
            sending = nil
            state.card?.sending = nil
            state.card?.hint = allow ? "Allowing…" : "Sending…"
            phase(state.phase)
            // Two sessions with one title share a tab label: only the newer is taken to be the open tab.
            if let session = index.sessions[need.id], !index.sessions.values.contains(where: {
                $0.id != session.id && $0.title == session.title && $0.cwd == session.cwd && ($0.updatedAt ?? 0) > (session.updatedAt ?? 0)
            }) {
                let outcome = allow ? await LiveSession.allow(session) : await LiveSession.send(text, to: session)
                if live(outcome, need: need, text: text, allow: allow) { return }
            } else if allow {
                _ = live(.notOpen, need: need, text: text, allow: true) // a Yes is only ever pressed, never sent
                return
            }
            do {
                let fork = try await waitUntilQuiet(need)
                try await API.reply(to: need.id, text: text, fork: fork)
                sent[need.id, default: []].append(SentMessage(text: text, date: Date()))
                remember("assistant", "[sent to \(need.project), id=\(need.id)] \(text.prefix(240))")
                updateCard(need.id)
                if state.card?.sending == nil {
                    state.card?.hint = nil
                    state.card?.sent = fork ? "Sent to a copy of \(need.project)." : "Sent to \(need.project)."
                    if state.visible { state.flash(.check, seconds: 1.6) }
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

    /// What came of typing into the session's tab. False: it isn't open in one, send it the old way.
    private func live(_ outcome: LiveSession.Outcome, need: NeedCard, text: String, allow: Bool) -> Bool {
        switch outcome {
        case .done(let app):
            sessionThreadAt = now
            if allow {
                remember("assistant", "[allowed \(need.project)'s request, id=\(need.id)] \(text.prefix(160))")
            } else {
                sent[need.id, default: []].append(SentMessage(text: text, date: Date()))
                remember("assistant", "[typed into \(need.project)'s tab in \(app), id=\(need.id)] \(text.prefix(240))")
            }
            updateCard(need.id)
            state.card?.hint = nil
            state.card?.sent = allow ? "Allowed in \(app)." : "Sent in \(need.project)'s tab."
            if state.visible { state.flash(.check, seconds: 1.6) }
            dashboard.live(.init(phase: "idle", doing: allow ? "Allowed \(need.project)" : "Sent to \(need.project)"))
        case .notOpen where !allow:
            Log.note("live send: \(need.project) isn't open in an editor tab, sending in the background")
            return false
        case .notOpen:
            state.card?.hint = "\(need.project) का tab नहीं मिला, वहाँ जाके Yes दबा दो।"
        case .draft:
            state.card?.hint = "\(need.project) के box में आपका draft पड़ा है, उसे भेजो या हटाओ, फिर बोलो।"
        case .noPrompt:
            state.card?.hint = "\(need.project) अभी permission नहीं माँग रहा।"
        case .failed(let why):
            Log.note("live: \(why)")
            state.card?.hint = "\(need.project) में नहीं हो पाया, एक बार खुद देख लो।"
        }
        overlay.showCard()
        if !pushActive && work == nil && state.phase != .speaking { settle() }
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
        if let codex = codexSending {
            codex.cancel()
            codexSending = nil
            notice(Self.cancelled)
            remember("assistant", Self.cancelled)
            Log.note("send cancelled (codex)")
            return true
        }
        if !peerKeys.isEmpty {
            peerKeys.forEach { PeerSend.write(.deny, key: $0) }
            peerKeys = []
            Log.note("send cancelled (the computer agent's message to a session)")
        }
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

    /// The computer agent is about to message another session. It goes only after the same
    /// four-second cancel as any send: the agent's call waits in `Vesper --guard` for this verdict.
    private func confirmPeerSend(key: String, to: String, text: String) {
        if !peerKeys.isEmpty { peerKeys.append(key); return }
        if to.hasPrefix("#") {
            Task { [weak self] in await self?.confirmProjectSend(key: key, name: String(to.dropFirst()), text: text) }
            return
        }
        guard let entry = Peers.named(to, in: Peers.live()), let session = index.sessions[entry.sessionID] else {
            Log.note("peer send: no live session by that name, nothing sent")
            PeerSend.write(.unknown, key: key)
            return
        }
        guard state.card?.sending == nil else {
            PeerSend.write(.busy, key: key)
            return
        }
        guard !Safety.requestsAppControl(text) else {
            PeerSend.write(.deny, key: key)
            return
        }
        let need = enriched(session)
        peerKeys = [key]
        linger?.cancel()
        focus(need)
        state.card?.sending = .init(need: need, text: text, seconds: 4)
        overlay.showCard()
        _ = keys.enableEscape(true)
        Log.note("peer send: counting down for \(need.project)")
        sending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self else { return }
            let decided = peerKeys
            peerKeys = []
            sending = nil
            // Closing the card is not a yes, the same as for any send.
            guard state.card?.sending != nil else {
                decided.forEach { PeerSend.write(.deny, key: $0) }
                return
            }
            state.card?.sending = nil
            decided.forEach { PeerSend.write(.allow, key: $0) }
            sent[need.id, default: []].append(SentMessage(text: text, date: Date()))
            remember("assistant", "[Vesper messaged \(need.project), id=\(need.id)] \(text.prefix(240))")
            sessionThreadAt = now
            updateCard(need.id)
            state.card?.sent = "Sent to \(need.project)."
            if state.visible { state.flash(.check, seconds: 1.6) }
            overlay.showCard()
            phase(state.phase)
        }
    }

    /// The computer agent is about to tell a project (mcp__mac__project): the project's card counts
    /// down four seconds like any send, and the tool's call waits in `Vesper --guard` for the verdict.
    private func confirmProjectSend(key: String, name: String, text: String) async {
        guard let project = try? ProjectTool.match(name, in: await ProjectTool.projects()) else {
            Log.note("project send: no project by that name, nothing sent")
            PeerSend.write(.unknown, key: key)
            return
        }
        guard state.card?.sending == nil, peerKeys.isEmpty else {
            PeerSend.write(.busy, key: key)
            return
        }
        guard !Safety.requestsAppControl(text) else {
            PeerSend.write(.deny, key: key)
            return
        }
        let need = NeedCard(project: project.id, name: project.name, message: text)
        peerKeys = [key]
        countDown(need, text: text) { [weak self] in
            guard let self else { return }
            let decided = peerKeys
            peerKeys = []
            decided.forEach { PeerSend.write(.allow, key: $0) }
            remember("assistant", "[Vesper told #\(project.name)] \(text.prefix(240))")
            sessionThreadAt = now
            state.card?.sent = "Sent to #\(project.name). Its coordinator picks the sessions."
            if state.visible { state.flash(.check, seconds: 1.6) }
            overlay.showCard()
            phase(state.phase)
        } denied: { [weak self] in
            guard let self else { return }
            peerKeys.forEach { PeerSend.write(.deny, key: $0) }
            peerKeys = []
        }
    }

    /// "user-apis mein login fix kar", planned without the computer agent: the words go to the
    /// project's coordinator after the four-second cancel, and Vesper says its answer or its question.
    /// Work it started is told once, when it's done (the project's attention note).
    private func startProjectSend(_ name: String, text: String) async -> Bool {
        guard !Safety.requestsAppControl(text) else { showAnswer(Safety.refusal); return false }
        guard state.card?.sending == nil else { showAnswer("A message is already counting down."); return false }
        let all: [ProjectTool.Project]
        do { all = try await ProjectTool.projects() } catch {
            showAnswer(String(describing: error))
            return false
        }
        guard let project = ProjectTool.match(name, in: all) else {
            showAnswer("कौन सा project? " + all.prefix(6).map(\.name).joined(separator: ", "))
            return false
        }
        let need = NeedCard(project: project.id, name: project.name, message: text)
        countDown(need, text: text) { [weak self] in
            guard let self else { return }
            state.card?.hint = "Sent to #\(project.name). Its coordinator is reading the project…"
            overlay.showCard()
            phase(state.phase)
            let message: ProjectTool.Message
            do { message = try await ProjectTool.tell(project, text) } catch {
                state.card?.hint = "Couldn’t reach #\(project.name). \(error)"
                overlay.showCard()
                return
            }
            remember("assistant", "[told #\(project.name)] \(text.prefix(240))")
            sessionThreadAt = now
            state.card?.hint = nil
            let jobs = message.jobs ?? []
            state.card?.sent = message.status == "thinking" ? "Sent to #\(project.name). Its answer will be in the channel."
                : jobs.isEmpty ? "#\(project.name) answered." : "#\(project.name): \(jobs.count) job\(jobs.count == 1 ? "" : "s") started."
            if state.visible { state.flash(.check, seconds: 1.6) }
            overlay.showCard()
            if let words = ProjectTool.spoken(message, project: project) {
                remember("assistant", "[#\(project.name) answered] \(words.prefix(400))")
                deliver(words)
            }
            if !pushActive && work == nil && state.phase != .speaking { settle() }
        } denied: {}
        return true
    }

    /// The four-second cancel for a project card: the same countdown and Cancel (Esc) as any send.
    private func countDown(_ need: NeedCard, text: String, sent: @escaping @MainActor () async -> Void,
                           denied: @escaping @MainActor () -> Void) {
        linger?.cancel()
        present(VesperCard(mode: .overview, needs: [need]))
        state.card?.sending = .init(need: need, text: text, seconds: 4)
        overlay.showCard()
        _ = keys.enableEscape(true)
        Log.note("project send: counting down for \(need.project)")
        sending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { denied(); return }
            guard let self else { return }
            sending = nil
            // Closing the card is not a yes, the same as for any send.
            guard state.card?.sending != nil else { denied(); return }
            state.card?.sending = nil
            await sent()
        }
    }

    /// A session told the computer agent something on its own, or answered after the request
    /// ended: the agent's one-line account reaches the user, spoken in a conversation, else shown.
    private func peerMessage(_ full: String) {
        let (reply, _) = AnswerVisual.split(full)
        let marker = reply.uppercased().filter(\.isLetter)
        guard marker != "DONE", marker != "SKIP", let words = firstText(reply) else { return }
        Log.note("computer: passed on what a session said")
        remember("assistant", "[a session's message, passed on] \(words)")
        if state.session, computing == nil, work == nil, !pushActive { deliver(words) } else { notice(words) }
    }

    private func cardAction(_ action: CardAction) {
        switch action {
        case .dependencies:
            state.card?.expanded.toggle()
            overlay.showCard()
        case .review(let need, let url):
            guard need.content.review == url, state.card?.visibleNeeds.contains(need) == true else { return }
            openReview(url)
        case .open(let id):
            interrupt(keepSend: true)
            do { try openTask(id); settle() } catch { showAnswer(explain(error)) }
        case .focus(let need):
            interrupt(keepSend: true)
            if need.signal == .needsYou, let session = index.sessions[need.id] { askFor(session) } else { focus(need) }
            settle()
        case .saveKey(let need, let typed):
            guard state.card?.visibleNeeds.contains(need) == true else { return }
            if cardID != need.id { focus(need) }
            saveKey(need, typed: typed)
        case .guide(let need):
            interrupt(keepSend: true)
            if cardID != need.id { focus(need) }
            guide(need)
        case .link(let url):
            openReview(url)
        case .choose(let need, let option):
            interrupt(keepSend: true)
            if startSending(need, text: option) { settle() }
        case .cancel:
            cancelPendingSend()
            if !pushActive && work == nil {
                speaker.stop()
                settle()
            }
        case .more:
            guard let card = state.card else { return }
            present(VesperCard(mode: .queue, needs: card.needs))
            fadeCard()
        case .dismiss(let id):
            guard var card = state.card, card.needs.count > 1, card.sending == nil else { return }
            card.needs.removeAll { $0.id == id }
            if cardID == id {
                card.stored = nil
                card.hint = nil
                card.sent = nil
                card.focusedID = nil
            }
            present(card)
            fadeCard()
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

    /// The last 30 words at most: side talk that goes on doesn't pile up.
    private func keepFragment(_ text: String) {
        fragment = (text.split(separator: " ").suffix(30).joined(separator: " "), now)
    }

    private func fragmentJoined(_ words: String) -> String {
        guard let fragment, now - fragment.at < Self.fragmentSeconds else { return words }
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
        // Talking about an agent a moment ago, and not to the computer agent since: the planner
        // has the thread in RECENT and knows who "isko" is.
        if !steering, let threadAt = sessionThreadAt, now - threadAt < 120, threadAt >= (lastComputer?.at ?? 0) { return nil }
        // Chips on screen: "wo wala dikha", "theek hai" may be about them, and only the planner sees BACKGROUND.
        if !steering, !background.items.isEmpty { return nil }
        let aboutCard = state.card != nil && Instant.pointsAtSomething(text)
        guard steering || (command == .question && !aboutCard
                           && !Instant.aboutSessions(text, projects: index.projects)) else { return nil }
        if log { Log.note("route: computer directly (\(steering ? "steering" : "not about sessions"))") }
        guard case .app(let name)? = instantDone?.action else { return (text, steering) }
        return ("(Vesper already opened \(name).) \(text)", steering)
    }

    /// True when the turn is over: done, answered, or cancelled. False hands it to the agent.
    private func reflex(_ text: String, addressed: Bool) async -> Bool {
        guard let agent = ComputerAgent.Configuration() else { return false }
        let opened = openedApp
        let asked = now
        var reply: String?
        var started = "now"
        if let early, Reflex.sameWords(early.text, text), early.opened == opened {
            self.early = nil
            reply = await early.reply.value
            // The early call didn't know the name was said; "nothing for Vesper" is asked again.
            if addressed, let value = reply, Reflex.decode(value) == .act([], say: "") { reply = nil }
            // "Still speaking, wait" was about the words so far; now they're final: ask again.
            if let value = reply, Reflex.decode(value) == .wait { reply = nil }
            if reply != nil { started = "early" }
        }
        self.early = nil
        if reply == nil {
            do {
                let screen = await turnLook?.value(within: 0.25)
                let request = Reflex.request(text, opened: opened, earlier: conversationSoFar(before: text), addressed: addressed,
                                             screen: screen?.brief)
                reply = try await Reflex.brain.ask(request, path: agent.claude, model: agent.model)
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
        case .wait:
            // Final words, yet "wait": nothing asked of Vesper so far. Kept to join the next words.
            Log.note("reflex: unfinished, kept to join the next words (\(ms))")
            keepFragment(text)
            setAside()
            timing?.brain = "reflex"
            timing?.planned = now
            respond("")
            return true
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
            if steps.isEmpty && say.isEmpty && addressed {
                // Called by name and still nothing: silence felt stuck. Ask what to do.
                Log.note("reflex: for Vesper but nothing asked yet, she asks what to do (\(ms))")
                keepFragment(text)
                timing?.brain = "reflex"
                timing?.planned = now
                let ask = "हाँ, बताइए क्या करना है?"
                remember("assistant", ask)
                respond(ask)
                return true
            }
            Log.note("reflex: \(steps.isEmpty ? "nothing for Vesper, kept to join the next words" : Reflex.kinds(steps)) (\(ms))")
            if steps.isEmpty && say.isEmpty {
                keepFragment(text)
                setAside()
            }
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
            // Done without a word: say so on screen, under their words, so it never looks stuck.
            if say.isEmpty, OrbState.captionsOn, let done = Reflex.summary(steps) {
                state.did = done
                overlay.present()
                fadeHeard(after: 5)
            }
            if !say.isEmpty { remember("assistant", say) }
            respond(say)
            return true
        }
    }

    private func fire(_ action: Instant) {
        var sessionID: String?
        switch action {
        case .go where DryRun.on, .open where DryRun.on, .app where DryRun.on:
            Log.note("dry run: instant \(action) not done")
        case .task(let project):
            // That project has a chip: open its panel, the same place the card would have been.
            if background.matching(project) != nil, openWork(matching: project) {
                Log.note("work: opened by voice")
                return
            }
            guard let need = need(for: project) else { return }
            focus(need)
            sessionID = need.id
        case .go(let project):
            guard let need = need(for: project), (try? openTask(need.id)) != nil else { return }
            sessionID = need.id
        case .open(let project):
            guard let need = need(for: project), (try? openWindow(need.id)) != nil else { return }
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
    private func compute(_ asked: String) {
        guard let configuration = ComputerAgent.Configuration() else {
            notice("Claude CLI nahi mila, computer ka kaam nahi ho sakta.")
            return
        }
        // What they said is the job; the conversation says what "haan khol do" refers to.
        var request = asked
        if let need = state.card?.asking.flatMap({ _ in state.card?.focused }), !asked.contains(need.project) {
            request = "(Also on screen, only if their words are about it: \(need.project)'s agent is waiting for this: "
                + "\(need.reading?.ask ?? need.ask))\n" + request
        }
        let earlier = conversationSoFar(before: asked)
        if !earlier.isEmpty { request = "(The conversation so far, oldest first:\n\(earlier))\n" + request }
        // What they were looking at: words for every fact, and the picture itself.
        let look = turnLook.flatMap { $0.age < 90 ? $0 : nil } ?? ScreenLook()
        computeID &+= 1
        let id = computeID
        computing?.cancel()
        background.computer()
        computerTask = asked
        heldReply = nil
        Log.note("computer: \(asked.prefix(160))\(earlier.isEmpty ? "" : " (with the conversation so far)")")
        computing = Task { [weak self] in
            let screen = await look.value(within: 1.5)
            let full = (screen.map { "(The screen when they spoke:\n\($0.detail))\n" } ?? "") + request
            self?.observe?("COMPUTER: " + full)
            if screen == nil { Log.note("computer: no screen picture this time") }
            await ComputerAgent.shared.warm(configuration)
            do {
                let reply = try await ComputerAgent.shared.run(full, picture: screen?.picture?.jpeg) { step in
                    Task { @MainActor in self?.computerStepped(step, id: id) }
                }
                self?.computed(reply, request: asked, id: id)
            } catch is CancellationError {
            } catch {
                self?.computeFailed(error, request: asked, id: id)
            }
        }
        computerStepped("Working", id: id)
    }

    private func computerStepped(_ step: String, id: Int) {
        guard id == computeID, computing != nil else { return }
        background.step(step, apps: appNames)
        observe?("  step: " + step)
        Log.note("computer step: \(step)")
        overlay.present()
        if !pushActive, work == nil, state.phase != .speaking { phase(.working) }
    }

    private func computed(_ full: String, request: String, id: Int) {
        guard id == computeID else { return }
        // A last "VISUAL: {json}" line is the answer's card; it is shown, never spoken.
        let (reply, visual) = AnswerVisual.split(full)
        computing = nil
        computerTask = nil
        lastComputer = (request, reply, now)
        observe?("COMPUTER DONE")
        remember("assistant", "[computer did: \(request.prefix(160))] \(reply)")
        Log.note("computer done")
        // Done or not meant for her: nothing to say, the screen already shows it.
        let marker = reply.uppercased().filter(\.isLetter)
        if marker == "DONE" || marker == "SKIP" {
            background.finish(BackgroundWork.computerID)
            if !pushActive && work == nil { settle() }
            return
        }
        if let visual {
            Log.note("computer: answer card (\(visual.kindName))")
            background.finish(BackgroundWork.computerID)
            background.answer(visual, spoken: reply)
            deliver(reply)
            return
        }
        background.finish(BackgroundWork.computerID, held: true)
        deliver(reply, workID: BackgroundWork.computerID)
    }

    private func computeFailed(_ error: Error, request: String, id: Int) {
        guard id == computeID else { return }
        computing = nil
        computerTask = nil
        background.finish(BackgroundWork.computerID, failed: true)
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
    private func deliver(_ reply: String, workID: String? = nil) {
        if pushActive || work != nil || paused != nil {
            heldReply = reply
            heldWorkID = workID
            return
        }
        if let workID { background.retire(workID) }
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
        background.finish(BackgroundWork.computerID, answer: "Stopped", failed: true)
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
        guard state.phase == .idle else { return }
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

    /// The conversation for a brain that wasn't in every turn (the reflex's two processes, the
    /// computer agent): the last 8 lines of the past hour, across conversations, without the
    /// words being answered now.
    private func conversationSoFar(before current: String) -> String {
        let cutoff = Date().timeIntervalSince1970 - HistoryStore.keep
        var recent = Array(lines.filter { $0.at >= cutoff })
        if let last = recent.last, last.role == "user", current.contains(last.text) || last.text == HistoryStore.clean(current) {
            recent.removeLast()
        }
        return Self.transcript(recent.suffix(8))
    }

    nonisolated static func transcript(_ lines: some Sequence<HistoryStore.Line>) -> String {
        lines.map { line in
            let who = line.role == "user" ? "User" + (line.seen.map { " (looking at \($0))" } ?? "") + ": " : "Vesper: "
            return who + String(line.text.prefix(300))
        }.joined(separator: "\n")
    }

    /// A look at the screen for the words being said now, unless one was just taken.
    private func lookAtScreen(fresh: Bool = false) {
        if !fresh, let look = speakingLook, look.age < 12 { return }
        speakingLook = ScreenLook()
    }

    private func remember(_ role: String, _ text: String) {
        let seen = role == "user" ? turnLook?.snapshot?.label.map { String($0.prefix(110)) } : nil
        lines.append(.init(role: role, text: HistoryStore.clean(text), at: Date().timeIntervalSince1970,
                           seen: seen.map(HistoryStore.clean)))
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
            if let card = state.card, card.mode != .queue {
                for need in card.needs {
                    guard let session = index.sessions[need.id], need.updatedAt != session.updatedAt
                        || need.signal != session.signal else { continue }
                    details.prefetch(session)
                    read(session)
                    updateCard(need.id)
                }
            }
            background.reconcile(index.sessions)
            // No announcement at launch; the first snapshot is only the baseline.
            if batch.startup(sessions, full: full, now: now, canSpeak: !busy) != nil { return }
            for session in sessions where !session.signal.warrantsBriefing { batch.remove(session.id) }
            for session in changed { queue(BriefingItem(session: session)) }
        }
    }

    private func queue(_ item: BriefingItem) {
        batch.add(item, now: now)
        guard let deadline = batch.deadline else { return }
        // Use the existing coalescing interval to prepare the visual before the
        // drop. brief() and askFor() reuse this revision's in-flight task.
        if item.signal == .needsYou, let id = item.sessionID, let session = index.sessions[id] {
            if session.signal == .needsYou {
                background.waiting(id, project: firstText(session.projectName) ?? "Agent")
                // The orb, when it is up, raises a hand too.
                if state.visible { state.flash(.hand) }
            }
            read(session)
        }
        briefing?.cancel()
        briefing = Task { [weak self] in
            guard let self else { return }
            do { try await Task.sleep(for: .seconds(max(0, deadline - now))) } catch { return }
            // Never cut into a turn or an open card; in a conversation, a quiet moment is enough.
            while busy && !quietMoment {
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
            guard let story = batch.take(now: now, canSpeak: true) else { return }
            brief(story)
        }
    }

    /// A conversation is open and nobody is talking, speaking or working: room for one line.
    private var quietMoment: Bool {
        state.session && state.phase == .listening && work == nil && computing == nil && paused == nil
            && state.card?.sending == nil && now - heardAt > 2.5
    }

    /// Something changed while you were busy elsewhere. In a conversation,
    /// an agent that newly needs them is also said in one short line (the user's choice, 2026-12-18:
    /// the silent card went unnoticed); outside one it stays silent.
    private func brief(_ story: Story) {
        guard !story.text.isEmpty else { return }
        let sessions = story.sessionIDs.compactMap { index.sessions[$0] }
        guard !sessions.isEmpty else { return }
        let stack = VesperCard.notifications(sessions.map(enriched), over: state.card)
        if state.session, quietMoment, let session = sessions
            .filter({ session in
                session.signal == .needsYou && toldNeeds[session.id] != (session.updatedAt ?? 0)
                    && stack.visibleNeeds.contains { $0.id == session.id }
            })
            .max(by: { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }) {
            Log.note("need: telling them in the conversation")
            askFor(session, stack: stack)
            for other in sessions where other.id != session.id { read(other) }
            return
        }
        remember("assistant", story.text)
        conversation.remember(story.text, ids: story.sessionIDs)
        for session in sessions where session.signal == .needsYou { read(session) }
        present(stack)
        // An update nobody asked for doesn't open the mic: talk heard then wasn't meant for Vesper.
        if state.session { settle() } else { fadeCard() }
    }
}
