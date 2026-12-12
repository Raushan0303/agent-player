import Foundation

/// One agent on the stage: a Claude Code session or a Codex session, as /api/stage lists it.
struct StageTile: Decodable, Sendable, Equatable, Identifiable {
    struct Brief: Decodable, Sendable, Equatable {
        let state, verdict, headline, summary, error: String?
        let t, reviewed: Double?
    }

    let id: String
    let sid: String
    let kind: String
    let project: String
    let cwd: String?
    let name: String?
    let state: String?
    let doing: String?
    let waiting: String?
    let waitingOn: String?
    let headline: String?
    let said: String?
    let updatedAt: Double?
    let model: String?
    let host: String?
    let agents: Int?
    let verdict: Brief?

    var isCodex: Bool { kind == "codex" }
    var title: String { firstText(name, headline) ?? project }

    /// The one line under the title: what it is doing, else what it waits on, else where it stands.
    var line: String? {
        if let doing = firstText(doing) { return doing }
        if let waiting = firstText(waiting) { return "Waiting on " + waiting }
        return firstText(headline, said)
    }

    var stateLabel: String {
        switch state {
        case "needs": "Needs you"
        case "working": "Working"
        case "waiting": "Waiting"
        case "quiet": "Quiet"
        case "done": "To review"
        case "stuck": "Stuck"
        default: "Idle"
        }
    }
}

struct StageList: Decodable, Sendable { let items: [StageTile] }

/// What Vesper's reviewer said about one agent's work.
struct Verdict: Codable, Sendable, Equatable {
    struct Change: Codable, Sendable, Equatable { let what: String; let `where`: String }
    struct Issue: Codable, Sendable, Equatable { let severity: String; let what: String; let `where`: String; let fix: String }
    struct Diagram: Codable, Sendable, Equatable {
        struct Node: Codable, Sendable, Equatable { let id, label, kind, state: String }
        struct Edge: Codable, Sendable, Equatable { let from, to, label: String }
        let title: String
        let nodes: [Node]
        let edges: [Edge]
    }

    let verdict: String
    let title: String
    let headline: String
    let summary: String
    let did: [Change]
    let issues: [Issue]
    let verified: [String]
    let unverified: [String]
    let approve_message: String
    let redo_message: String
    let diagram: Diagram?

    var label: String {
        switch verdict {
        case "good": "Looks good"
        case "needs_work": "Needs work"
        case "wrong": "Wrong"
        case "risky": "Risky"
        default: "Unclear"
        }
    }

    /// What Vesper asks after the verdict: approve a good job, send the rest back.
    var question: String { verdict == "good" ? "Approve करूँ?" : "फिर से करवाऊँ?" }
}

struct FileChange: Decodable, Sendable, Equatable, Identifiable {
    let path: String
    let rel: String
    let repo: String?
    let state: String
    let patch: String?
    let added: Int
    let removed: Int
    let note: String?

    var id: String { path }
    var name: String { (rel as NSString).lastPathComponent }
}

struct StageDetail: Decodable, Sendable, Equatable {
    let tile: StageTile
    let verdict: Verdict?
    let verdictState: String?
    let verdictError: String?
    let verdictAt: Double?
    let reviewed: Double?
    let changes: [FileChange]
}

enum StageAPI {
    /// Stage ids are the Claude session id, or "codex:<uuid>" for Codex.
    nonisolated static func route(_ id: String) -> (kind: String, sid: String)? {
        let codex = id.hasPrefix("codex:")
        let sid = codex ? String(id.dropFirst(6)) : id
        guard UUID(uuidString: sid) != nil else { return nil }
        return (codex ? "codex" : "claude", sid)
    }

    private static func url(_ path: String) -> URL? { URL(string: "http://127.0.0.1:7777/api/stage" + path) }

    private static func get<T: Decodable>(_ path: String, timeout: Double = 10) async throws -> T {
        guard let url = url(path) else { throw ServiceError.unavailable }
        let (data, response) = try await Transport.session.data(for: URLRequest(url: url, timeoutInterval: timeout))
        try Transport.validate(response)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private static func post(_ path: String, body: Data = Data("{}".utf8)) async throws {
        guard let url = url(path) else { throw ServiceError.unavailable }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("1", forHTTPHeaderField: "X-Agent-Player")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        let (_, response) = try await Transport.session.data(for: request)
        try Transport.validate(response)
    }

    static func list() async throws -> [StageTile] {
        let list: StageList = try await get("")
        return list.items
    }

    static func detail(_ id: String) async throws -> StageDetail {
        guard let (kind, sid) = route(id) else { throw ServiceError.unknownProject }
        return try await get("/\(kind)/\(sid)", timeout: 15)
    }

    /// Starts the reviewer; the verdict arrives on the detail a minute or two later.
    static func startVerdict(_ id: String) async throws {
        guard let (kind, sid) = route(id) else { throw ServiceError.unknownProject }
        try await post("/\(kind)/\(sid)/verdict")
    }

    static func markReviewed(_ id: String) async throws {
        guard let (kind, sid) = route(id) else { throw ServiceError.unknownProject }
        try await post("/\(kind)/\(sid)/reviewed")
    }

    /// Continues a Codex session with a message (Claude sessions go through `API.reply`).
    static func sendToCodex(_ id: String, text: String) async throws {
        guard let (kind, sid) = route(id), kind == "codex" else { throw ServiceError.unknownProject }
        struct Body: Encodable { let prompt: String }
        try await post("/codex/\(sid)/send", body: try JSONEncoder().encode(Body(prompt: String(text.prefix(8000)))))
    }
}
