import AppKit

/// Vesper's conversation loop, Skydive-style: answers are cards, voice only when asked.
///
/// hidden ──"Vesper…" / ⌥⌥──▶ listening ──words──▶ thinking ──▶ card (top right)
///    ▲                                                            │
///    └──── the card slides away ◀── lingering (follow-ups need no name) ◀┘
///
/// A task that needs you slides in as a small card (peek). "kya hai" opens it in place,
/// "le chalo" opens the task page, "kya pending hai" lists every open question, "go" or
/// "ok karo" answers the agent, "video-studio ko bolo …" instructs one. Anything sent to
/// an agent waits four seconds on screen first; any word, Esc Esc or Cancel stops it.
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
    private var sending: Task<Void, Never>?
    private var batch = BriefingBatcher()
    private var index = SessionIndex()
    private var history: [Message] = []
    private var conversation = Conversation()
    private var turnSource = Summon.manual
    private(set) var wakeEnabled = !UserDefaults.standard.bool(forKey: "disableWake")
    var voice = Voice.selected(UserDefaults.standard.string(forKey: "voiceID")) {
        didSet { UserDefaults.standard.set(voice.rawValue, forKey: "voiceID") }
    }
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    private var busy: Bool { state.phase != .idle || state.lingering }
    private static let cancelled = "Cancelled. Nothing was sent."

    func start() {
        // Like Skydive: answers appear as text. Vesper talks only when asked to.
        state.quiet = !UserDefaults.standard.bool(forKey: "speakAloud")
        overlay.toggle = { [weak self] in self?.toggle() }
        overlay.onCard = { [weak self] in self?.cardAction($0) }
        keys.toggle = { [weak self] in self?.toggle() }
        keys.stop = { [weak self] in self?.stop() }
        _ = keys.install() // ⌃⌥Space, a quiet backup. Voice is the primary way in.
        keys.installDoubleOption() // ⌥ ⌥ opens Vesper.
        dashboard.onError = { [weak self] in self?.showAnswer($0) }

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
        for task in [feed, work, briefing, hideNotice, linger, sending] { task?.cancel() }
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
        UserDefaults.standard.set(!state.quiet, forKey: "speakAloud")
        guard state.quiet, state.phase == .speaking else { return }
        interrupt()
        settle()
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
        overlay.hideCard()
        input.monitor(wake: wakeEnabled)
    }

    private func interrupt() {
        work?.cancel()
        work = nil
        linger?.cancel()
        state.lingering = false
        speaker.stop()
        cancelPendingSend()
    }

    private func summoned(_ source: Summon) {
        Log.note("summoned \(source) phase=\(state.phase) lingering=\(state.lingering)")
        switch source {
        case .interruption: guard state.phase == .speaking else { return }
        case .followUp: guard state.lingering else { return }
        case .manual, .wake: break
        }
        listen(source)
    }

    private func listen(_ source: Summon) {
        turnSource = source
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
        let card = state.card
        let focused = card?.mode == .queue ? nil : card?.needs.first
        let command = VoiceCommand.interpret(text, sessionID: focused?.id ?? conversation.sessionID,
                                             options: focused?.options ?? [], projects: index.projects)
        // Without the name, a one- or two-word scrap ("Hello.") is more likely the room.
        let words = text.split { !$0.isLetter && !$0.isNumber }.count
        let unaddressed = if case .followUp = turnSource { command == .question && words < 3 } else { false }
        guard VoiceCommand.readable(text), !unaddressed else {
            Log.note("ignored \(unaddressed ? "short follow-up" : "unreadable") turn")
            if state.card != nil { settle() } else { stop() }
            return
        }
        Log.note("command \(command)")
        do {
            switch command {
            case .dismiss:
                if card?.hint == Self.cancelled { settle() } else { stop() }
            case .back:
                phase(.working)
                try await dashboard.back()
                try Task.checkCancellation()
                stop()
            case .show(let id):
                try openTask(id)
            case .expand:
                if let card, card.mode == .peek, card.needs.count > 1 { showQueue(card.needs) }
                else if let focused { focus(focused) }
                else { showQueue() }
            case .speak:
                speakCard()
            case .pending:
                showQueue()
            case .project(let name):
                if let need = need(for: name) { focus(need) } else { try await answer(text, act: true) }
            case .choose(let choice):
                choose(choice, card: card, focused: focused)
            case .instruct(let project, let words):
                let target = project.flatMap(need(for:)) ?? focused
                    ?? conversation.sessionID.flatMap { index.sessions[$0] }.map(NeedCard.init)
                guard let target else {
                    hint("Which task? Say “video-studio ko bolo …”.")
                    return
                }
                startSending(target, text: words)
            case .question:
                try await answer(text, act: true)
            }
        } catch {
            if !Task.isCancelled { showAnswer(explain(error)) }
        }
    }

    private func answer(_ question: String, act: Bool) async throws {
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
        remember("user", question)
        remember("assistant", response.answer)
        conversation.remember(response.answer, ids: response.session_ids)
        let needs = response.session_ids.compactMap { index.sessions[$0] }.map(NeedCard.init)
            .sorted { ($0.signal == .needsYou ? 0 : 1) < ($1.signal == .needsYou ? 0 : 1) }
        present(VesperCard(mode: .answer, answer: response.answer, needs: Array(needs.prefix(3))),
                aloud: VoiceCommand.asksToSpeak(question))
    }

    // MARK: Cards

    /// Puts a card up at the top right and keeps listening for a follow-up.
    private func present(_ card: VesperCard, aloud: Bool = false) {
        state.card = card
        readout("")
        overlay.showCard()
        if aloud || !state.quiet { speak(card.spoken) } else { settle() }
    }

    /// The card stays, the orb goes, and a follow-up needs no name until it fades.
    private func settle() {
        overlay.hide()
        let seconds: Double = switch state.card?.mode {
        case .peek: 15
        case .queue, .overview: 30
        case .answer: 20
        case nil: Conversation.followUpSeconds
        }
        lingerForFollowUp(seconds: seconds)
    }

    private func showAnswer(_ text: String) {
        present(VesperCard(mode: .answer, answer: text))
    }

    private func hint(_ text: String) {
        guard state.card != nil else { showAnswer(text); return }
        state.card?.hint = text
        state.card?.sent = nil
        overlay.showCard()
        settle()
    }

    /// "kya hai": one task opened in place, with its options and what waits on you.
    private func focus(_ need: NeedCard) {
        conversation.remember(need.ask, ids: [need.id])
        present(VesperCard(mode: .overview, answer: "", needs: [need]))
    }

    /// "kya pending hai": the latest open question of every project, newest first.
    private func showQueue(_ given: [NeedCard]? = nil) {
        present(VesperCard(mode: .queue, answer: "", needs: given ?? pendingNeeds()))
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
        let best = sessions.filter { $0.signal == .needsYou }.max(by: newest) ?? sessions.max(by: newest)
        return best.map(NeedCard.init)
    }

    /// "le chalo": the task's page on the dashboard, with its overview kept on the card.
    private func openTask(_ id: String) throws {
        phase(.working)
        try dashboard.show(id: id)
        guard let session = index.sessions[id] else { settle(); return }
        var card = VesperCard(mode: .overview, answer: "", needs: [NeedCard(session: session)])
        card.hint = "Opened on the dashboard. “wapas le chalo” brings you back."
        conversation.remember(card.needs[0].ask, ids: [id])
        present(card)
    }

    private func speakCard() {
        guard let text = firstText(state.card?.spoken, conversation.story) else { return }
        speak(text)
    }

    private func speak(_ text: String) {
        linger?.cancel()
        state.lingering = false
        overlay.present()
        phase(.speaking)
        input.monitor(wake: wakeEnabled, speaking: text)
        speaker.say(text, voice: voice) { [weak self] in self?.settle() }
    }

    private func choose(_ choice: Choice, card: VesperCard?, focused: NeedCard?) {
        if let card, card.mode == .queue {
            if case .ordinal(let index) = choice, card.needs.indices.contains(index) { focus(card.needs[index]) }
            else { hint("Say a project’s name or “pehla” to open one.") }
            return
        }
        guard let need = focused else {
            hint("Nothing is open to answer. Ask “kya pending hai”.")
            return
        }
        guard let option = choice.pick(from: need.options) else {
            hint(need.options.isEmpty
                 ? "This one needs your own words: “\(need.project) ko bolo …”, or “le chalo”."
                 : "Say which one: " + need.options.prefix(3).map { "“\(CardView.chip($0))”" }.joined(separator: " or ") + ".")
            return
        }
        startSending(need, text: option)
    }

    // MARK: Answering an agent

    /// Shows what will be sent, waits four seconds, then answers the agent. Any word,
    /// Esc Esc or Cancel during the wait stops it.
    private func startSending(_ need: NeedCard, text: String) {
        guard !Safety.requestsAppControl(text) else {
            hint(Safety.refusal)
            return
        }
        linger?.cancel()
        var card = VesperCard(mode: .overview, answer: "", needs: [need])
        card.sending = .init(need: need, text: text, seconds: 4)
        state.card = card
        readout("")
        overlay.showCard()
        overlay.hide()
        phase(.idle)
        state.lingering = true
        input.monitor(wake: wakeEnabled, followUp: true) // "ruko" cancels
        _ = keys.enableEscape(true)
        sending?.cancel()
        sending = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            guard let self, state.card?.sending != nil else { return }
            sending = nil
            state.card?.sending = nil
            state.card?.hint = "Sending…"
            _ = keys.enableEscape(false)
            Log.note("sending a reply to \(need.project)")
            do {
                try await API.reply(to: need.id, text: text, fork: need.forks)
                state.card?.hint = nil
                state.card?.sent = need.forks ? "Sent to \(need.project). It carries on in a copy of the session."
                    : "Sent to \(need.project)."
            } catch {
                state.card?.hint = "I couldn’t send that. Say “le chalo” to answer it on the dashboard."
            }
            overlay.showCard()
            settle()
        }
    }

    private func cancelPendingSend() {
        sending?.cancel()
        sending = nil
        guard state.card?.sending != nil else { return }
        state.card?.sending = nil
        state.card?.hint = Self.cancelled
        overlay.showCard()
        _ = keys.enableEscape(false)
        Log.note("send cancelled")
    }

    private func cardAction(_ action: CardAction) {
        switch action {
        case .open(let id):
            interrupt()
            do { try openTask(id) } catch { showAnswer(explain(error)) }
        case .focus(let need):
            interrupt()
            focus(need)
        case .choose(let need, let option):
            interrupt()
            startSending(need, text: option)
        case .cancel:
            cancelPendingSend()
            settle()
        case .close:
            stop()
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
        interrupt()
        if state.card != nil { // A follow-up that came to nothing: keep the card.
            readout("")
            settle()
            if issue != .timeout { notice(issue.message) }
            return
        }
        if issue == .timeout && state.readout.isEmpty {
            rest() // Woken by mistake: fade away silently.
            return
        }
        rest()
        notice(issue.message)
    }

    private func phase(_ next: Phase) {
        if next != state.phase { Log.note("phase \(state.phase) -> \(next)") }
        state.phase = next
        _ = keys.enableEscape(next == .listening || next == .speaking)
    }

    private func notice(_ text: String) {
        Log.note("notice: \(text)")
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

    // MARK: Session feed and proactive cards

    private func receive(_ event: FeedEvent) {
        switch event {
        case .connection(let connected):
            state.connected = connected
        case .attention(let note):
            queue(BriefingItem(session: note.sessionId.flatMap { index.sessions[$0] }, note: note))
        case .sessions(let sessions, let full):
            let changed = index.merge(sessions, full: full)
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
        let needs = story.sessionIDs.compactMap { index.sessions[$0] }.map(NeedCard.init)
        present(VesperCard(mode: .peek, answer: story.text, needs: Array(needs.prefix(4))))
    }
}
