import Foundation

/// One agent's need, as the top-right card shows it.
struct NeedCard: Equatable, Identifiable, Sendable {
    let id: String
    let project: String
    let task: String
    let ask: String
    let why: String?
    let options: [String]
    let signal: Signal
    let updatedAt: Double?
    /// Dependencies still waiting on the user ("Your go on the team designer").
    let waitingOnYou: [String]
    let content: TaskContent
    /// What it needs and how to give it, once Vesper has read the agent's words.
    var reading: NeedReading?

    init(session: Session) {
        self.init(session: session, details: nil, sent: [])
    }

    /// A message to a whole project (its coordinator), as the card shows it while it counts down.
    static let projectPrefix = "project:"
    init(project id: String, name: String, message: String) {
        self.id = Self.projectPrefix + id
        project = "#" + name
        task = "The project's coordinator"
        ask = message
        why = nil
        options = []
        signal = .update
        updatedAt = nil
        waitingOnYou = []
        content = TaskContent(task: "The project's coordinator picks the sessions", now: message)
    }

    /// The project folder of a project card, else nil.
    var projectID: String? { id.hasPrefix(Self.projectPrefix) ? String(id.dropFirst(Self.projectPrefix.count)) : nil }

    init(session: Session, details: SessionDetails?, sent: [SentMessage]) {
        let brief = session.current
        content = TaskContent(session: session, details: details, sent: sent)
        id = session.id
        project = firstText(session.projectName, details?.project) ?? "Agent"
        task = content.task ?? ""
        let permission = session.attention?.kind == "permission"
        signal = session.signal
        ask = permission ? "A permission request is waiting in this session."
            : firstText(content.ask, content.now, content.task) ?? ""
        why = permission ? nil : firstText(brief?.needs_you?.why)
        let choices = brief?.needs_you?.options.flatMap { $0.isEmpty ? nil : $0 } ?? details?.options
            ?? brief?.asks?.last(where: { Signal($0.status) == .needsYou })?.options ?? []
        options = permission ? [] : Array(choices.filter { firstText($0) != nil }.prefix(4))
        updatedAt = session.updatedAt
        waitingOnYou = (brief?.dependencies ?? []).filter { dependency in
            dependency.on?.lowercased().contains("you") == true && Signal(dependency.state) != .done
                && dependency.state?.lowercased() != "done"
        }.prefix(3).compactMap { firstText($0.what) }
    }

    var headline: String {
        switch signal {
        case .needsYou: "\(project) needs you"
        case .done: "\(project) is done"
        case .stuck: "\(project) is stuck"
        default: project
        }
    }

    var initials: String {
        let words = project.split { "-_ .".contains($0) }.prefix(2)
        return words.compactMap(\.first).map { String($0).uppercased() }.joined().nilIfEmpty ?? "?"
    }

    var age: String {
        guard let updatedAt else { return "" }
        let minutes = Int((Date().timeIntervalSince1970 * 1000 - updatedAt) / 60_000)
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m" }
        if minutes < 48 * 60 { return "\(minutes / 60)h" }
        return "\(minutes / 1440)d"
    }

    /// "go: start them, after …" is chosen by saying "go".
    static func lead(_ option: String) -> String {
        let head = option.split(separator: ":", maxSplits: 1).first.map(String.init) ?? option
        return head.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
    }
}

struct SentMessage: Equatable, Sendable {
    let text: String
    let date: Date?
    var age: String {
        guard let date else { return "" }
        let minutes = max(0, Int(-date.timeIntervalSinceNow / 60))
        if minutes < 1 { return "now" }
        if minutes < 60 { return "\(minutes)m ago" }
        return minutes < 1440 ? "\(minutes / 60)h ago" : "\(minutes / 1440)d ago"
    }
}

/// A single task has no transcript, answer paragraph or placeholder rows.
struct TaskContent: Equatable, Sendable {
    let task, now, ask, next: String?
    let sent: [SentMessage]
    let dependencies: [String]
    let review: URL?

    init(task: String?, now: String?) {
        self.task = task
        self.now = now
        ask = nil
        next = nil
        sent = []
        dependencies = []
        review = nil
    }

    init(session: Session, details: SessionDetails?, sent: [SentMessage]) {
        let brief = session.current
        task = firstText(brief?.task, brief?.goal, details?.task, details?.goal, session.title)
        let message = details?.agent_last_messages?.last
        let sentence = message.map { String($0.prefix { !".!?।\n".contains($0) }) }
        now = firstText(brief?.headline, details?.now, sentence)
        if session.attention?.kind == "permission" {
            ask = "A permission request is waiting in this session."
        } else {
            ask = firstText(brief?.ask, details?.needs_the_user,
                            session.signal == .needsYou ? session.attention?.text : nil)
        }
        next = firstText(brief?.next, details?.next, brief?.after_goal, details?.after_goal)
        dependencies = (details?.dependencies ?? brief?.dependencies ?? []).prefix(3).compactMap { dependency in
            firstText([dependency.what, dependency.on, dependency.state].compactMap { firstText($0) }.joined(separator: " · "))
        }
        review = details?.safeLinks.first ?? SessionDetails.reviewLinks(brief?.review).first
        var messages = sent
        if let request = firstText(details?.last_request), !sent.contains(where: { $0.text == request }) {
            messages.insert(SentMessage(text: request, date: details?.requestTime), at: 0)
        }
        self.sent = messages
    }
}

struct VesperCard: Equatable {
    enum Mode: Equatable { case peek, overview, queue }

    struct Sending: Equatable {
        let need: NeedCard
        let text: String
        let seconds: Double
        var began = Date()
    }

    var mode: Mode
    var needs: [NeedCard]
    // The most recently spoken need can be second on screen. Never reorder the
    // notifications just to change which session a follow-up will address.
    var focusedID: String?
    var expanded = false
    var sending: Sending?
    var sent: String?
    var hint: String?
    /// The key the user pasted for this need, by name, once it's in the project's env file.
    var stored: String?

    var visibleNeeds: ArraySlice<NeedCard> { needs.prefix(2) }

    var focused: NeedCard? {
        guard mode != .queue else { return nil }
        return visibleNeeds.first { $0.id == focusedID } ?? needs.first
    }

    /// Keep the original slot for a revision. New needs arrive below it, including
    /// when two consecutive briefs arrive while the first is still on screen.
    static func notifications(_ incoming: [NeedCard], over previous: Self?) -> Self {
        let existing = previous?.mode == .queue ? [] : previous?.needs.filter { $0.signal == .needsYou } ?? []
        var needs = existing
        for need in incoming {
            if let index = needs.firstIndex(where: { $0.id == need.id }) {
                needs[index] = need
            } else {
                needs.append(need)
            }
        }
        let waiting = needs.filter { $0.signal == .needsYou }
        return Self(mode: existing.isEmpty ? .peek : previous?.mode ?? .peek,
                    needs: waiting.isEmpty ? needs : waiting, focusedID: previous?.focused?.id)
    }

    var asking: NeedReading? {
        guard let need = focused, need.signal == .needsYou else { return nil }
        return need.reading
    }

    /// A key still to be pasted: the card stays until it's saved or closed.
    var awaitingKey: Bool {
        guard mode != .queue else { return false }
        return visibleNeeds.contains { need in
            guard let secret = need.reading?.secret else { return false }
            return need.id != focused?.id || stored != secret.name
        }
    }

    var title: String {
        if mode == .queue { return needs.isEmpty ? "Nothing is pending" : needs.count == 1 ? "1 thing is pending" : "\(needs.count) things are pending" }
        guard let first = needs.first else { return "Vesper" }
        if needs.count > 1 {
            let waiting = needs.filter { $0.signal == .needsYou }.count
            return waiting > 1 ? "\(waiting) agents need you" : "\(needs.count) updates"
        }
        return first.headline
    }

}

enum Choice: Equatable {
    case affirm, ordinal(Int), word(String)

    func pick(from options: [String]) -> String? {
        switch self {
        case .affirm:
            options.first(where: {
                let word = NeedCard.lead($0).split(separator: " ").first
                return ["approve", "yes", "go", "accept"].contains(word ?? "")
            }) ?? options.first
        case .ordinal(let index): options.indices.contains(index) ? options[index] : nil
        case .word(let word): options.first { NeedCard.lead($0) == word }
        }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
