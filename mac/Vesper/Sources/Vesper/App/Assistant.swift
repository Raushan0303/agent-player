import AppKit

/// Vesper's conversation loop.
///
/// hidden ──"Vesper…"──▶ listening ──final words──▶ thinking ─▶ (opening) ─▶ speaking
///    ▲                                                                         │
///    └──── fade after ~4 s of silence ◀── lingering (a follow-up needs no name) ◀┘
///
/// Proactive briefings enter at "speaking" and linger the same way, so the user can
/// answer "take me there" / "le chalo" or "skip" without saying the name again.
@MainActor
final class Assistant {
    let state = OrbState()
    lazy var overlay = Overlay(state: state)
    private let input = VoiceInput()
    private let credentials = VoiceCredentials()
    private lazy var speaker = Speaker(credentials: credentials)
    private let keys = HotKeys()
    private let dashboard = Dashboard()
    private var feed: Task<Void, Never>?
    private var work: Task<Void, Never>?
    private var hideNotice: Task<Void, Never>?
    private var briefing: Task<Void, Never>?
    private var linger: Task<Void, Never>?
    private var batch = BriefingBatcher()
    private var index = SessionIndex()
    private var history: [Message] = []
    private var conversation = Conversation()
    private(set) var wakeEnabled = !UserDefaults.standard.bool(forKey: "disableWake")
    var voice = Voice.selected(UserDefaults.standard.string(forKey: "voiceID")) {
        didSet { UserDefaults.standard.set(voice.rawValue, forKey: "voiceID") }
    }
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    private var busy: Bool { state.phase != .idle || state.lingering }

    func start() {
        state.quiet = UserDefaults.standard.bool(forKey: "quiet")
        overlay.toggle = { [weak self] in self?.toggle() }
        keys.toggle = { [weak self] in self?.toggle() }
        keys.stop = { [weak self] in self?.stop() }
        _ = keys.install() // A quiet backup. Voice is the primary way in.
        dashboard.onError = { [weak self] in self?.say($0) }

        input.onSummon = { [weak self] in self?.summoned($0) }
        input.onTranscript = { [weak self] in self?.transcript($0) }
        input.onLevel = { [weak self] in self?.state.level = $0 }
        input.onError = { [weak self] issue in self?.failed(issue) }
        input.onNotice = { [weak self] in self?.notice($0) }
        rest()

        feed = Task { [weak self] in
            await SSE.watch { [weak self] in self?.receive($0) }
        }
    }

    func shutdown() {
        keys.uninstall()
        for task in [feed, work, briefing, hideNotice, linger] { task?.cancel() }
        input.stop()
        speaker.stop()
    }

    // MARK: Settings

    func toggleWake() {
        wakeEnabled.toggle()
        UserDefaults.standard.set(!wakeEnabled, forKey: "disableWake")
        if !busy { rest() }
    }

    func toggleQuiet() {
        state.quiet.toggle()
        UserDefaults.standard.set(state.quiet, forKey: "quiet")
        guard state.quiet, state.phase == .speaking else { return }
        let text = state.readout
        interrupt()
        showSilently(text)
    }

    // MARK: Turn flow

    func toggle() {
        if state.phase == .listening { stop() } else { listen(.manual) }
    }

    func stop() {
        interrupt()
        rest()
    }

    /// Back to the resting state: invisible, mic open only for the wake word.
    private func rest() {
        linger?.cancel()
        state.lingering = false
        phase(.idle)
        readout("")
        if state.hint.isEmpty { overlay.hide() }
        input.monitor(wake: wakeEnabled)
    }

    private func interrupt() {
        work?.cancel()
        work = nil
        linger?.cancel()
        state.lingering = false
        speaker.stop()
    }

    private func summoned(_ source: Summon) {
        switch source {
        case .interruption: guard state.phase == .speaking else { return }
        case .followUp: guard state.lingering else { return }
        case .manual, .wake: break
        }
        listen(source)
    }

    private func listen(_ source: Summon) {
        interrupt()
        readout("")
        phase(.listening)
        overlay.present()
        input.listen(source, credential: credentials.deepgram, projects: index.projects)
    }

    private func transcript(_ update: Transcript) {
        guard state.phase == .listening else { return }
        readout(update.text)
        guard update.final else { return }
        let text = update.text
        phase(.thinking)
        input.monitor(wake: wakeEnabled) // Saying the name again restarts the turn.
        work = Task { [weak self] in await self?.handle(text) }
    }

    private func handle(_ text: String) async {
        do {
            switch VoiceCommand.interpret(text, sessionID: conversation.sessionID) {
            case .dismiss:
                stop()
            case .back:
                phase(.working)
                try await dashboard.back()
                try Task.checkCancellation()
                remember("user", text)
                stop()
            case .show(let id):
                phase(.working)
                try dashboard.show(id: id)
                remember("user", text)
                let project = index.sessions[id]?.projectName ?? "this project"
                try await answer("In two or three sentences, tell me what's on screen for \(project): where it stands and what it needs from me.",
                                 asked: text, act: false)
            case .question:
                try await answer(text, asked: text, act: true)
            }
        } catch {
            if !Task.isCancelled { say(explain(error)) }
        }
    }

    private func answer(_ question: String, asked: String, act: Bool) async throws {
        let response = try await API.ask(question, history: history)
        try Task.checkCancellation()
        if act {
            switch response.action {
            case .focus, .open:
                if let id = response.session_ids.first {
                    phase(.working)
                    try dashboard.show(id: id)
                }
            case .back:
                phase(.working)
                try await dashboard.back()
            case .none: break
            }
            try Task.checkCancellation()
        }
        if act { remember("user", asked) }
        remember("assistant", response.answer)
        conversation.remember(response.answer, ids: response.session_ids)
        say(response.answer)
    }

    private func say(_ text: String) {
        linger?.cancel()
        state.lingering = false
        overlay.present()
        guard !state.quiet else {
            showSilently(text)
            return
        }
        phase(.speaking)
        readout(text)
        input.monitor(wake: wakeEnabled, speaking: text)
        speaker.say(text, voice: voice) { [weak self] in self?.lingerForFollowUp() }
    }

    private func showSilently(_ text: String) {
        phase(.idle)
        readout(text)
        lingerForFollowUp(seconds: 9)
    }

    /// After Vesper speaks, keep listening briefly so a follow-up needs no wake word.
    private func lingerForFollowUp(seconds: Double = Conversation.followUpSeconds) {
        phase(.idle)
        state.lingering = true
        input.monitor(wake: wakeEnabled, followUp: true)
        linger?.cancel()
        linger = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard let self, state.lingering else { return }
            rest()
        }
    }

    private func failed(_ issue: VoiceIssue) {
        interrupt()
        if issue == .timeout && state.readout.isEmpty {
            rest() // Woken by mistake: fade away silently.
            return
        }
        rest()
        notice(issue.message)
    }

    private func phase(_ next: Phase) {
        state.phase = next
        _ = keys.enableEscape(next == .listening || next == .speaking)
    }

    private func notice(_ text: String) {
        hideNotice?.cancel()
        state.hint = text
        overlay.present()
        hideNotice = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(6)) } catch { return }
            guard let self else { return }
            state.hint = ""
            if !busy { overlay.hide() }
        }
    }

    private func readout(_ text: String) {
        state.readout = text.replacingOccurrences(of: "\n", with: " ")
    }

    private func explain(_ error: Error) -> String {
        (error as? ServiceError ?? .unavailable).explanation
    }

    private func remember(_ role: String, _ text: String) {
        history.append(Message(role: role, text: text))
        history = Array(history.suffix(10))
    }

    // MARK: Session feed and proactive briefings

    private func receive(_ event: FeedEvent) {
        switch event {
        case .connection(let connected):
            state.connected = connected
        case .attention(let note):
            queue(BriefingItem(session: note.sessionId.flatMap { index.sessions[$0] }, note: note))
        case .sessions(let sessions, let full):
            let changed = index.merge(sessions, full: full)
            if let story = batch.startup(sessions, full: full, now: now, canSpeak: !busy) {
                brief(story)
                return
            }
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
            while busy { // Never talk over the user; wait for the current turn to end.
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
            guard let story = batch.take(now: now, canSpeak: true) else { return }
            brief(story)
        }
    }

    private func brief(_ story: Story) {
        guard !story.text.isEmpty else { return }
        remember("assistant", story.text)
        conversation.remember(story.text, ids: story.sessionIDs)
        say(story.text)
    }
}
