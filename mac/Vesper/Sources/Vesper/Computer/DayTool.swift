import Foundation

/// The computer agent's way into the user's day: today's goals and where the time went, through
/// Agent Player's /api/day, the same data Vesper Core's Day view draws. Vesper's DayTracker
/// records the time; Agent Player keeps the goals and sorts the time under them.
enum DayTool {
    struct Goal: Decodable, Equatable { let id: String; let text: String; let done: Bool }
    private struct Goals: Decodable { let goals: [Goal] }
    private struct Summary: Decodable { let text: String }
    private struct Problem: Decodable { let detail: String? }

    enum Failure: Error, CustomStringConvertible {
        case unreachable, server(Int, String?)
        var description: String {
            switch self {
            case .unreachable: "Agent Player isn't answering on port 7777, so the day can't be read or changed now."
            case .server(let code, let detail): detail.map { "Agent Player said: \($0)" } ?? "Agent Player answered \(code)."
            }
        }
    }

    static let actions = ["summary", "add", "done", "undone", "rename", "remove"]

    static func run(action: String?, text: String?, goal: String?) async throws -> String {
        let action = (action ?? "summary").lowercased().trimmingCharacters(in: .whitespaces)
        let text = text?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
        if DryRun.on, !["", "summary"].contains(action), ProcessInfo.processInfo.environment["VESPER_DAY_API"] == nil {
            return "Dry run: the goals weren't changed (\(action) \(text ?? goal ?? ""))."
        }
        switch action {
        case "", "summary":
            let summary: Summary = try await call("GET", "day/summary")
            return summary.text
        case "add":
            guard let text else { return "add needs text: the goal in the user's words." }
            let added: Goal = try await call("POST", "day/goals", body: ["text": String(text.prefix(200))])
            return "Added to today's goals: “\(added.text)” [id \(added.id)]."
        case "done", "undone", "rename", "remove":
            let goals: Goals = try await call("GET", "day?sort=false")
            let chosen: Goal
            switch pick(goal ?? (action == "rename" ? nil : text), in: goals.goals) {
            case .success(let g): chosen = g
            case .failure(let why): return why.message
            }
            switch action {
            case "remove":
                let _: [String: Bool] = try await call("DELETE", "day/goals/\(chosen.id)")
                return "Took “\(chosen.text)” off today's goals."
            case "rename":
                guard let text else { return "rename needs text: the goal's new words." }
                let renamed: Goal = try await call("PUT", "day/goals/\(chosen.id)", body: ["text": String(text.prefix(200))])
                return "Renamed it to “\(renamed.text)”."
            default:
                let done = action == "done"
                let _: Goal = try await call("PUT", "day/goals/\(chosen.id)", body: ["done": done])
                return done ? "Marked “\(chosen.text)” done." : "“\(chosen.text)” is open again."
            }
        default:
            return "Unknown action \(action). Use one of: \(actions.joined(separator: ", "))."
        }
    }

    struct Unclear: Error, Equatable { let message: String }

    /// Which goal the words mean: its id, its number in the summary ("2"), or the goal whose text the
    /// words match best. Ties and no match come back as a question naming the goals.
    static func pick(_ said: String?, in goals: [Goal]) -> Result<Goal, Unclear> {
        let listing = goals.enumerated().map { "\($0.offset + 1). “\($0.element.text)” [id \($0.element.id)]" }.joined(separator: "; ")
        guard !goals.isEmpty else { return .failure(Unclear(message: "There are no goals today.")) }
        guard let key = said?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty else {
            if goals.count == 1 { return .success(goals[0]) }
            return .failure(Unclear(message: "Which goal? Pass goal: \(listing)."))
        }
        if let exact = goals.first(where: { $0.id == key }) { return .success(exact) }
        let number = key.lowercased().replacingOccurrences(of: "goal", with: "").trimmingCharacters(in: CharacterSet(charactersIn: " #.:"))
        if let n = Int(number), (1...goals.count).contains(n) { return .success(goals[n - 1]) }
        let low = key.lowercased()
        let wanted = Self.words(low)
        let scored = goals.map { g -> (Goal, Int) in
            let t = g.text.lowercased()
            if t == low { return (g, 1000) }
            var s = t.contains(low) || low.contains(t) ? 100 : 0
            let have = Set(Self.words(t))
            s += wanted.filter { w in have.contains(w) || (w.count >= 4 && have.contains { $0.hasPrefix(w) || w.hasPrefix($0) && $0.count >= 4 }) }.count
            return (g, s)
        }
        let best = scored.map(\.1).max() ?? 0
        let top = scored.filter { $0.1 == best }
        if best > 0, top.count == 1 { return .success(top[0].0) }
        return .failure(Unclear(message: (best > 0 ? "More than one goal fits. " : "No goal matches “\(key)”. ") + "Pass goal as one of: \(listing)."))
    }

    private static let common: Set<String> = ["the", "a", "an", "to", "of", "on", "in", "for", "and", "my", "wala", "wali", "ka", "ki", "ke", "ko", "goal"]
    static func words(_ s: String) -> [String] {
        s.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { $0.count >= 2 && !common.contains($0) }
    }

    /// Agent Player's API; a test can point it at another port on this Mac, never off it.
    static var base: String {
        let wanted = ProcessInfo.processInfo.environment["VESPER_DAY_API"] ?? ""
        return wanted.hasPrefix("http://127.0.0.1:") && wanted.hasSuffix("/api/") ? wanted : "http://127.0.0.1:7777/api/"
    }

    private static func call<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
        guard let url = URL(string: base + path) else { throw Failure.unreachable }
        var request = URLRequest(url: url, timeoutInterval: path.hasPrefix("day/summary") ? 30 : 12)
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
            let detail = (try? JSONDecoder().decode(Problem.self, from: data))?.detail
            throw Failure.server(http.statusCode, detail)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}
