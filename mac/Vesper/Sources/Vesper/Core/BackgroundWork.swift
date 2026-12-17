import Foundation
import Observation

/// A projection of work in progress. Never keep a Session, VesperCard, send draft,
/// computer request, tool arguments or conversation history here.
struct WorkItem: Identifiable, Equatable {
    enum Kind: String { case ask, review, computer, need, answer }
    enum Phase { case cooking, needsYou, done, failed }

    let kind: Kind
    let source: String
    var project: String
    var title: String
    var phase: Phase = .cooking
    var startedAt = Date()
    var finishedAt: Date?
    var steps: [String] = []
    var result: String?
    var inPlace = false
    var app: String?
    var totalSteps: Int?
    var verdict: String?
    var issues: [Verdict.Issue] = []
    var answer: AnswerVisual?

    var id: String { "\(kind.rawValue):\(source)" }
    var terminal: Bool { phase == .done || phase == .failed }
    var status: String {
        switch phase {
        case .needsYou: return "waiting for you"
        case .failed: return "couldn’t finish"
        case .done: return kind == .answer ? "answer" : "done"
        case .cooking:
            switch kind {
            case .ask: return "asking…"
            case .review: return "reviewing…"
            case .need: return "checking…"
            case .answer: return "answer"
            case .computer:
                guard !steps.isEmpty else { return "working…" }
                return "step \(steps.count)" + (app.map { " · " + $0 } ?? "")
            }
        }
    }
}

@Observable @MainActor
final class BackgroundWork {
    private(set) var items: [WorkItem] = []
    private(set) var cards: [String] = []
    private(set) var openID: String?
    @ObservationIgnored var changed: () -> Void = {}
    @ObservationIgnored private var expiry: [String: Task<Void, Never>] = [:]
    /// Waiting chips the user put away. Each stays away until its session stops
    /// waiting; the next time that session needs them, the chip comes back.
    @ObservationIgnored private var hidden: Set<String> = []
    @ObservationIgnored private var answers = 0

    func order(queue: Bool = false) -> (visible: [WorkItem], hidden: [WorkItem]) {
        let front = ([openID].compactMap { $0 } + cards.filter { $0 != openID }).compactMap(item)
        let chips = items.filter { $0.id != openID && !cards.contains($0.id) && !(queue && $0.kind == .need) }
        return (front + chips.prefix(3), Array(chips.dropFirst(3)))
    }

    func item(_ id: String) -> WorkItem? { items.first { $0.id == id } }

    /// Keep each surface's identity across retries, reader revisions and folds.
    private func put(_ item: WorkItem) {
        expiry.removeValue(forKey: item.id)?.cancel()
        if let index = items.firstIndex(where: { $0.id == item.id }) {
            items[index] = item
        } else {
            items.insert(item, at: 0)
        }
        changed()
    }

    @discardableResult
    func ask(_ session: String, project: String, question: String, inPlace: Bool) -> String {
        let item = WorkItem(kind: .ask, source: session, project: project, title: question, inPlace: inPlace)
        put(item)
        return item.id
    }

    func review(_ session: String, project: String) {
        cards.removeAll { $0 == "review:" + session }
        put(WorkItem(kind: .review, source: session, project: project, title: "Latest changes in " + project))
    }

    func reviewed(_ session: String, project: String, verdict: Verdict) {
        guard var item = item("review:" + session), item.phase == .cooking else { return }
        item.project = project
        item.title = firstText(verdict.title) ?? item.title
        item.phase = .needsYou
        item.finishedAt = .now
        item.result = verdict.headline
        item.verdict = verdict.verdict
        item.issues = verdict.issues
        if openID != item.id { cards.insert(item.id, at: 0) }
        put(item)
    }

    static let computerID = "computer:mac"

    func computer() {
        put(WorkItem(kind: .computer, source: "mac", project: "Computer", title: "Working on your Mac"))
    }

    /// ComputerAgent.label also returns free-form shell descriptions and key
    /// sequences. Only copy known tool labels and names from the safe app index.
    func step(_ label: String, apps: Set<String>) {
        guard label != "Working", var item = item(Self.computerID), item.phase == .cooking else { return }
        let safe: String
        switch label {
        case "Opening a link", "Reading the window", "Clicking", "Typing", "Filling it in", "Scrolling",
             "Looking at the screen", "Checking open apps", "Searching the web", "Reading a web page",
             "Reading a file", "Writing a file", "Looking through files", "Running a command":
            safe = label
        default:
            let parts = label.split(separator: " ", maxSplits: 1)
            if parts.count == 2, ["Opening", "Reading"].contains(parts[0]), apps.contains(parts[1].lowercased()) {
                let name = String(parts[1]).replacingOccurrences(of: "Google Chrome", with: "Chrome")
                item.app = name
                safe = "\(parts[0]) \(name)"
            } else if label.hasPrefix("Pressing ") {
                safe = "Using a keyboard shortcut"
            } else {
                safe = "Running a command"
            }
        }
        item.steps.append(safe)
        put(item)
    }

    /// The computer agent's answer as a card: it falls in while Vesper says it, folds into a chip
    /// after `linger` seconds unless it is open, and the chip stays a while to be reopened.
    @discardableResult
    func answer(_ visual: AnswerVisual, spoken: String, linger: Double = 30) -> String {
        answers &+= 1
        let item = WorkItem(kind: .answer, source: "\(answers)", project: visual.title, title: visual.subtitle,
                            phase: .done, finishedAt: .now, result: spoken, answer: visual)
        put(item)
        let id = item.id
        // Big by default: it balloons open as a panel, unless the user is already reading another one.
        if openID == nil { openID = id } else { cards.insert(id, at: 0) }
        changed()
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(linger))
            guard let self, cards.contains(id) || openID == id else { return }
            fold(id)
        }
        return id
    }

    func foldAnswers() {
        for id in cards where id.hasPrefix("answer:") { fold(id) }
    }

    func waiting(_ session: String, project: String) {
        let id = "need:" + session
        guard !hidden.contains(id), item(id)?.phase != .needsYou else { return }
        put(WorkItem(kind: .need, source: session, project: project, title: "Waiting for you", phase: .needsYou))
    }

    /// Keep only references to visible notifications. The secure field, countdown
    /// and agent content continue to belong to the existing card and its relay.
    func present(_ card: VesperCard?) {
        let needs = card?.needs ?? []
        let visible = card?.mode == .queue ? [] : Array(needs.prefix(2))
        let ids = visible.map { "need:" + $0.id }
        for need in needs where need.signal == .needsYou { waiting(need.id, project: need.project) }
        for need in visible where need.signal != .needsYou {
            if item("need:" + need.id)?.phase != .done {
                put(WorkItem(kind: .need, source: need.id, project: need.project, title: need.headline, phase: .done))
            }
        }
        let dismissed = cards.filter { $0.hasPrefix("need:") && !ids.contains($0) }
        for id in dismissed.reversed() { fold(id) }
        cards = ids + cards.filter { $0.hasPrefix("review:") || $0.hasPrefix("answer:") }
        items.removeAll { $0.kind == .need && $0.terminal && !ids.contains($0.id) && $0.finishedAt == nil }
        changed()
    }

    func reconcile(_ sessions: [String: Session]) {
        hidden = hidden.filter { sessions[String($0.dropFirst("need:".count))]?.signal == .needsYou }
        for item in items where item.kind == .need && item.phase == .needsYou
            && sessions[item.source]?.signal != .needsYou && !cards.contains(item.id) {
            finish(item.id)
        }
    }

    func finish(_ id: String, answer: String? = nil, failed: Bool = false, held: Bool = false) {
        guard var item = item(id), !item.terminal else { return }
        item.phase = failed ? .failed : .done
        item.finishedAt = .now
        item.result = answer
        cards.removeAll { $0 == id }
        put(item)
        if !held { retire(id) }
    }

    /// A single cancellable deadline per finished item. Reading a result pins
    /// it until the user closes the panel. No polling when idle.
    func retire(_ id: String) {
        guard let current = item(id), current.terminal, current.finishedAt != nil, openID != id else { return }
        expiry[id]?.cancel()
        expiry[id] = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(current.kind == .answer ? 90 : current.phase == .failed ? 7 : 3.5)) } catch { return }
            guard let self, !Task.isCancelled, openID != id, item(id)?.startedAt == current.startedAt else { return }
            expiry[id] = nil
            items.removeAll { $0.id == id }
            changed()
        }
    }

    /// The user hid a chip: a waiting session, or a result already read.
    /// Work still cooking is never hidden here, so its answer can't be lost.
    func dismiss(_ id: String) {
        guard let item = item(id), item.kind == .need || item.terminal else { return }
        if item.kind == .need { hidden.insert(id) }
        expiry[id]?.cancel()
        expiry[id] = nil
        cards.removeAll { $0 == id }
        if openID == id { openID = nil }
        items.removeAll { $0.id == id }
        changed()
    }

    func deferReviews() {
        for id in cards where id.hasPrefix("review:") { fold(id) }
        if let openID, openID.hasPrefix("review:") { fold(openID) }
    }

    func openCard(_ id: String) {
        if openID == id { openID = nil }
        if !cards.contains(id) { cards.insert(id, at: 0) }
        changed()
    }

    func fold(_ id: String) {
        cards.removeAll { $0 == id }
        // A task selected from +N must have a visible destination on close.
        if let index = items.firstIndex(where: { $0.id == id }), index >= 3 {
            let promoted = items.remove(at: index)
            items.insert(promoted, at: 0)
        }
        if openID == id { openID = nil }
        retire(id)
        changed()
    }

    func openWork(matching project: String, prepare: (WorkItem) -> Bool = { _ in true }) -> Bool {
        guard let match = matching(project) else { return false }
        return open(match.id, prepare: prepare)
    }

    @discardableResult
    func open(_ id: String, prepare: (WorkItem) -> Bool = { _ in true }) -> Bool {
        guard let current = item(id) else { return false }
        if id == openID { return true }
        guard prepare(current) else { return false }
        if let previous = openID { fold(previous) }
        expiry.removeValue(forKey: id)?.cancel()
        openID = id
        changed()
        return true
    }

    /// Exact normalized names outrank prefixes and substrings. On a tie prefer
    /// an actionable result, then active work, then the most recent result.
    func matching(_ project: String) -> WorkItem? {
        func key(_ name: String) -> String { name.lowercased().filter { $0.isLetter || $0.isNumber } }
        let query = key(project)
        guard !query.isEmpty else { return nil }
        func score(_ item: WorkItem) -> Int {
            let name = key(item.project)
            let match = name == query ? 40 : name.hasPrefix(query) ? 30 : name.contains(query) ? 20
                : item.app.map(key) == query ? 10 : 0
            return match == 0 ? 0 : match + (item.phase == .needsYou ? 2 : item.phase == .cooking ? 1 : 0)
        }
        return items.filter { score($0) > 0 }.max {
            let a = score($0), b = score($1)
            return a == b ? $0.startedAt < $1.startedAt : a < b
        }
    }
}
