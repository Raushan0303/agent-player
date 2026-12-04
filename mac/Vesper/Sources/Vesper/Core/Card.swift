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

    init(session: Session) {
        let brief = session.current
        id = session.id
        project = firstText(session.projectName) ?? "Agent"
        task = firstText(brief?.task, session.title) ?? "Untitled task"
        let permission = session.attention?.kind == "permission"
        signal = session.signal
        ask = permission ? "A permission request is waiting in this session."
            : firstText(brief?.ask, brief?.headline, session.attention?.text) ?? "Waiting for your reply."
        why = permission ? nil : firstText(brief?.needs_you?.why)
        options = permission ? [] : (brief?.needs_you?.options ?? []).compactMap { firstText($0) }.prefix(4).map { $0 }
        updatedAt = session.updatedAt
    }

    /// Like the dashboard: a session touched in the last hour may be open in an editor,
    /// so a reply continues in a copy instead of writing over it.
    var forks: Bool {
        guard let updatedAt else { return false }
        return Date().timeIntervalSince1970 * 1000 - updatedAt < 3_600_000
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

/// What the top-right card shows: Vesper's short brief and the needs behind it.
struct VesperCard: Equatable {
    struct Sending: Equatable {
        let need: NeedCard
        let text: String
        let seconds: Double
    }

    var answer: String
    var needs: [NeedCard] = []
    var sending: Sending?
    var sent: String?
    var hint: String?

    var title: String {
        guard let first = needs.first else { return "Vesper" }
        if needs.count > 1 { return "\(needs.count) agents need you" }
        return first.signal == .needsYou ? "\(first.project) needs you" : first.project
    }

    /// What "bol ke batao" says: the brief, never every line of the card.
    var spoken: String {
        if let text = firstText(answer) { return text }
        guard let first = needs.first else { return "" }
        return "\(first.project) needs you. \(first.ask)"
    }
}

enum Choice: Equatable {
    case affirm, ordinal(Int), word(String)

    func pick(from options: [String]) -> String? {
        switch self {
        case .affirm: options.first
        case .ordinal(let index): options.indices.contains(index) ? options[index] : nil
        case .word(let word): options.first { NeedCard.lead($0) == word }
        }
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
