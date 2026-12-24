import Foundation

/// Talking to a project, not a session: the user's words go to that project's coordinator in Agent
/// Player (agent_player/coordinator.py), which decides which sessions do the work, starts new ones and
/// reports in the project's channel. Vesper waits for the coordinator's answer (a few seconds), so it
/// can say it: an answer, a question, or which jobs it started. When those jobs finish, the project
/// tells the user once, through Agent Player's attention feed.
enum ProjectTool {
    struct Project: Decodable, Equatable { let id: String; let name: String; let path: String; let sessions: Int }
    private struct Projects: Decodable { let projects: [Project] }
    private struct Asked: Decodable { let coordinator: Message }

    struct Job: Decodable, Equatable {
        let n: Int
        let kind: String
        let title: String
        let task: String?
        let model: String
        let mode: String
        let status: String
        let after: [Int]?
    }

    struct Message: Decodable, Equatable {
        let id: String
        let status: String
        let reply: String?
        let question: String?
        let error: String?
        let jobs: [Job]?
    }

    enum Failure: Error, CustomStringConvertible {
        case unreachable, server(Int, String?)
        var description: String {
            switch self {
            case .unreachable: "Agent Player isn't answering on port 7777, so the project can't be reached now."
            case .server(let code, let detail): detail.map { "Agent Player said: \($0)" } ?? "Agent Player answered \(code)."
            }
        }
    }
    private struct Problem: Decodable { let detail: String? }

    /// How long Vesper waits for the coordinator's plan before leaving it to the channel.
    static let thinkWait: Double = 75

    static func projects() async throws -> [Project] {
        let list: Projects = try await call("GET", "channels/list")
        return list.projects
    }

    /// Which project the words name: its exact name, the name with spaces for dashes, or the one
    /// project whose name contains them. nil when none or more than one fits.
    static func match(_ said: String, in projects: [Project]) -> Project? {
        let key = norm(said.trimmingCharacters(in: CharacterSet(charactersIn: " #")))
        guard !key.isEmpty else { return nil }
        if let exact = projects.first(where: { norm($0.name) == key || $0.id == said }) { return exact }
        let close = projects.filter { norm($0.name).contains(key) || (key.count >= 4 && key.contains(norm($0.name))) }
        return close.count == 1 ? close[0] : nil
    }

    static func norm(_ s: String) -> String {
        String(s.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(Character.init))
    }

    static func listing(_ projects: [Project]) -> String {
        projects.map { "#\($0.name) (\($0.sessions) session\($0.sessions == 1 ? "" : "s"))" }.joined(separator: ", ")
    }

    /// Sends the words to the project's coordinator and waits for its plan.
    static func tell(_ project: Project, _ message: String) async throws -> Message {
        if DryRun.on, ProcessInfo.processInfo.environment["VESPER_PROJECT_API"] == nil {
            return Message(id: "dry", status: "answered", reply: "Dry run: nothing was sent to #\(project.name).", question: nil, error: nil, jobs: [])
        }
        let asked: Asked = try await call("POST", "channels/ask", body: ["project": project.id, "text": String(message.prefix(8000))])
        var m = asked.coordinator
        let start = Date()
        while m.status == "thinking", Date().timeIntervalSince(start) < thinkWait {
            try await Task.sleep(for: .seconds(1))
            let id = m.id
            m = try await call("GET", "channels/message?project=\(escape(project.id))&id=\(escape(id))")
        }
        return m
    }

    /// The tool's result, for the computer agent to act on.
    static func describe(_ m: Message, project: Project) -> String {
        if m.status == "thinking" {
            return "Sent to #\(project.name). Its coordinator is still reading the project; its answer and any jobs will be in the #\(project.name) channel, and the user hears when they finish. Reply DONE."
        }
        if let error = firstText(m.error) { return "Sent, but #\(project.name)'s coordinator failed: \(error)" }
        var lines = ["#\(project.name)'s coordinator answered: \(firstText(m.reply) ?? "(nothing)")"]
        if let q = firstText(m.question) { lines.append("It asks the user: \(q)") }
        let jobs = m.jobs ?? []
        if jobs.isEmpty {
            lines.append("It started no work.")
        } else {
            lines.append("It started \(jobs.count) job\(jobs.count == 1 ? "" : "s"):")
            for j in jobs {
                let where_ = j.kind == "send" ? "in the session “\(j.task ?? "?")”" : "in a new session"
                let wait = (j.after ?? []).isEmpty ? "" : ", after job \((j.after ?? []).map(String.init).joined(separator: " and "))"
                lines.append("\(j.n). \(j.title), \(where_) (\(j.model), \(j.mode == "build" ? "may change files" : "read only")\(wait)): \(j.status)")
            }
            lines.append("The user hears once when they finish.")
        }
        return lines.joined(separator: "\n")
    }

    /// What Vesper says itself when the planner sent it (no computer agent in between).
    static func spoken(_ m: Message, project: Project) -> String? {
        if m.status == "thinking" { return nil }
        if let error = firstText(m.error) { return "#\(project.name) का coordinator जवाब नहीं दे पाया: \(error.prefix(120))" }
        if let q = firstText(m.question) { return q }
        if (m.jobs ?? []).isEmpty { return firstText(m.reply) }
        return nil // work started: the card says where, and the project tells the user when it's done
    }

    static func run(project said: String?, message: String?) async throws -> String {
        guard let message = firstText(message) else { return "message is required: what the user wants from the project, standing on its own." }
        let all = try await projects()
        guard let said = firstText(said), let project = match(said, in: all) else {
            return "No single project matches “\(said ?? "")”. Pass project as one of: \(listing(all))."
        }
        return describe(try await tell(project, message), project: project)
    }

    // MARK: Agent Player

    /// Agent Player's API; a test can point it at another port on this Mac, never off it.
    static var base: String {
        let wanted = ProcessInfo.processInfo.environment["VESPER_PROJECT_API"] ?? ""
        return wanted.hasPrefix("http://127.0.0.1:") && wanted.hasSuffix("/api/") ? wanted : "http://127.0.0.1:7777/api/"
    }

    private static func escape(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? s
    }

    private static func call<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
        guard let url = URL(string: base + path) else { throw Failure.unreachable }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("1", forHTTPHeaderField: "X-Agent-Player")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let data: Data, response: URLResponse
        do { (data, response) = try await Transport.session.data(for: request) } catch { throw Failure.unreachable }
        guard let http = response as? HTTPURLResponse else { throw Failure.unreachable }
        guard (200..<300).contains(http.statusCode) else {
            throw Failure.server(http.statusCode, (try? JSONDecoder().decode(Problem.self, from: data))?.detail)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
