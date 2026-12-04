import Foundation

struct BriefingItem: Equatable {
    let id: String
    let sessionID: String?
    let project: String
    let signal: Signal
    let detail: String?
    let permission: Bool

    init(session: Session?, note: Attention? = nil) {
        let brief = session?.current
        sessionID = firstText(note?.sessionId, session?.id)
        project = firstText(note?.project, session?.projectName) ?? "Agent Player"
        id = sessionID ?? "note-\(project)-\(note?.title ?? "")"
        signal = note != nil ? Signal(note?.kind) : session?.signal ?? .update
        permission = (note?.kind ?? session?.attention?.kind) == "permission"
        // Never narrate the raw shell command in a permission prompt.
        detail = permission ? nil : firstText(note?.text, brief?.ask, brief?.headline, note?.title)
    }
}

struct Story: Equatable {
    let text: String
    let sessionIDs: [String]

    init(_ items: [BriefingItem]) {
        sessionIDs = items.compactMap(\.sessionID)
        text = Self.describe(items)
    }

    private static func describe(_ items: [BriefingItem]) -> String {
        guard let first = items.first else { return "" }
        let name = String(first.project.prefix(48))
        if items.count == 1 {
            let lead: String = switch first.signal {
            case .done: "\(name) is done."
            case .needsYou: first.permission ? "\(name) needs your permission." : "\(name) needs your input."
            case .stuck: "\(name) is stuck."
            default: "There’s an update on \(name)."
            }
            guard let detail = first.detail else { return lead }
            return Conversation.narration("\(lead) \(detail)")
        }
        var phrases: [String] = []
        let done = items.filter { $0.signal == .done }.count
        let stuck = items.filter { $0.signal == .stuck }.count
        let needs = items.filter { $0.signal == .needsYou }.count
        let others = items.count - done - stuck - needs
        if done > 0 { phrases.append(done == 1 ? "One agent finished" : "\(done) agents finished") }
        if needs > 0 { phrases.append(needs == 1 ? "One needs you" : "\(needs) agents need you") }
        if stuck > 0 { phrases.append(stuck == 1 ? "One agent is stuck" : "\(stuck) agents are stuck") }
        if others > 0 { phrases.append(others == 1 ? "One new update" : "\(others) new updates") }
        if first.permission { phrases.append("\(name) needs your permission") }
        else if needs > 0 && first.signal == .needsYou { phrases.append("\(name) is first") }
        return phrases.joined(separator: ". ") + "."
    }
}

struct BriefingBatcher {
    private(set) var deadline: TimeInterval?
    private var pending: [String: BriefingItem] = [:]
    private var spoken: [String: TimeInterval] = [:]
    private var didBriefAtLaunch = false

    // No unsolicited "all clear" at login. An actionable summary uses the same
    // transient panel as subsequent events, and never brings up the idle orb.
    mutating func startup(_ sessions: [Session], full: Bool, asOf date: Date = .now,
                          now: TimeInterval, canSpeak: Bool) -> Story? {
        guard full, !didBriefAtLaunch else { return nil }
        didBriefAtLaunch = true
        guard canSpeak else { return nil }
        let nowMS = date.timeIntervalSince1970 * 1_000
        let recent = sessions.filter { session in
            guard let updated = session.updatedAt, (0...86_400_000).contains(nowMS - updated) else { return false }
            return session.signal == .needsYou || session.signal == .stuck
        }.sorted { lhs, rhs in
            let left = Self.priority(lhs), right = Self.priority(rhs)
            if left != right { return left < right }
            if lhs.updatedAt != rhs.updatedAt { return (lhs.updatedAt ?? 0) > (rhs.updatedAt ?? 0) }
            return lhs.id < rhs.id
        }
        guard !recent.isEmpty else { return nil }
        let top = recent.prefix(4)
        for session in top {
            remove(session.id)
            spoken[session.id] = now
        }
        return Story(top.map { BriefingItem(session: $0) })
    }

    private static func priority(_ session: Session) -> Int {
        if session.attention?.kind == "permission" { return 0 }
        return session.signal == .needsYou ? 1 : 2
    }

    mutating func add(_ item: BriefingItem, now: TimeInterval) {
        guard now - (spoken[item.id] ?? -.infinity) >= 60 else { return }
        if deadline == nil { deadline = now + 20 }
        pending[item.id] = item
    }

    mutating func remove(_ id: String) {
        pending[id] = nil
        if pending.isEmpty { deadline = nil }
    }

    mutating func clear() {
        pending.removeAll()
        deadline = nil
    }

    mutating func take(now: TimeInterval, canSpeak: Bool) -> Story? {
        guard let deadline, now >= deadline else { return nil }
        defer { clear() }
        guard canSpeak, !pending.isEmpty else { return nil }
        spoken = spoken.filter { now - $0.value < 60 }
        for id in pending.keys { spoken[id] = now }
        return Story(pending.values.sorted { $0.id < $1.id })
    }
}
