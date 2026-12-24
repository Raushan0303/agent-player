import Foundation

struct Message: Codable, Sendable {
    let role: String
    let text: String
}

struct Answer: Decodable, Sendable {
    enum Action: String, Decodable { case none, open, focus, back }
    let answer: String
    let session_ids: [String]
    let action: Action
    let cost: Double?
}

struct Brief: Decodable, Sendable, Equatable {
    struct Request: Decodable, Sendable, Equatable {
        let ask: String?
        let status: String?
        let options: [String]?
        let why: String?
    }
    struct Dependency: Decodable, Sendable, Equatable {
        let what: String
        let state: String?
        let on: String?
        let detail: String?
    }
    let status, task, headline, goal, next, after_goal, review: String?
    let needs_you: Request?
    let asks: [Request]?
    let dependencies: [Dependency]?
    let asks_done, asks_total: Int?
    let stale: Bool?

    var ask: String? {
        firstText(needs_you?.ask, asks?.last(where: { Signal($0.status) == .needsYou })?.ask)
    }
}

struct Attention: Decodable, Sendable, Equatable {
    let kind, title, text, project, sessionTitle, sessionId: String?
    let t: Double?
}

enum Signal: String, Sendable {
    case done = "Done", needsYou = "Needs you", stuck = "Stuck"
    case working = "Working", update = "Update", idle = "Idle"

    init(_ status: String?) {
        switch status?.lowercased().replacingOccurrences(of: "-", with: "_") {
        case "done": self = .done
        case "permission", "needs_you": self = .needsYou
        case "blocked", "stuck", "failed": self = .stuck
        // "stalled" is a long tool call or a quiet spell mid-turn: still working, nothing to announce.
        case "running", "working", "stalled": self = .working
        case "idle": self = .idle
        default: self = .update
        }
    }

    var warrantsBriefing: Bool { self == .needsYou || self == .done || self == .stuck }
}

struct Session: Decodable, Sendable, Identifiable, Equatable {
    let id: String
    let cwd, projectName, title, status: String?
    /// What it runs in: "claude-vscode" (an editor), "claude-desktop", "cli" (a terminal).
    let entrypoint: String?
    let updatedAt, cost: Double?
    let ctx, ctxWindow: Int?
    let brief: Brief?
    let attention: Attention?

    var current: Brief? { brief?.stale == true ? nil : brief }
    /// The tool call it waits for the user to allow ("Bash: npm test"), while a prompt is up.
    var permission: String? { attention?.kind == "permission" ? firstText(attention?.text) ?? "a tool" : nil }

    var signal: Signal {
        if Signal(attention?.kind) == .needsYou { return .needsYou }
        let live = Signal(status)
        // Mid-work, a brief's "needs you" or "done" is not news yet: only once the turn has ended.
        if live == .working { return .working }
        if live.warrantsBriefing { return live }
        let summary = Signal(current?.status)
        // "waiting" means the terminal stopped emitting output. It doesn't imply success.
        return summary == .update ? live : summary
    }
}

struct SessionList: Decodable, Sendable {
    let items: [Session]

    private enum CodingKeys: CodingKey { case items }
    init(from decoder: Decoder) throws {
        if let keyed = try? decoder.container(keyedBy: CodingKeys.self) {
            items = try keyed.decode([Session].self, forKey: .items)
        } else {
            items = try decoder.singleValueContainer().decode([Session].self)
        }
    }
}

struct SessionIndex {
    private(set) var sessions: [String: Session] = [:]

    var projects: [String] {
        Set(sessions.values.compactMap { firstText($0.projectName) }).sorted()
    }

    // Snapshot briefings are separate. Only known sessions can change state.
    mutating func merge(_ items: [Session], full: Bool) -> [Session] {
        var transitions: [Session] = []
        var next = full ? [:] : sessions
        for item in items {
            if let old = sessions[item.id], item.signal.warrantsBriefing, item.signal != old.signal {
                transitions.append(item)
            }
            next[item.id] = item
        }
        sessions = next
        return transitions
    }
}

func firstText(_ candidates: String?...) -> String? {
    for case let value? in candidates {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
    }
    return nil
}
