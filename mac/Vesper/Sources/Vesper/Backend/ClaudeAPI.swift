import Foundation

/// The quick calls (the reflex, the need reader) straight to the Claude API when
/// ANTHROPIC_API_KEY is in agent-player/.env: no process, no CLI overhead, and a new turn can
/// replace one in flight without restarting anything. Raw HTTP: Swift has no official SDK.
/// The warm `claude` process stays the fallback (see WarmClaude).
enum ClaudeAPI {
    struct Route: Equatable, Sendable {
        let key: String
        let model: String
    }

    enum Failure: Error, Equatable {
        /// This turn only: network, rate limit, overload. The warm process takes it.
        case transient(String)
        /// The key, the account or the request shape: it would fail again. Off until the key changes.
        case refused(String)

        var reason: String {
            switch self {
            case .transient(let why), .refused(let why): why
            }
        }
    }

    static let version = "2026-10-21"
    private static let messages = URL(string: "https://api.anthropic.com/v1/messages")!

    /// The route for one turn, read from .env each time, so a key added while Vesper runs is
    /// used from the next turn. Nil without a key, when the user chose Claude Max, or after the
    /// API refused this key. `VESPER_REFLEX_MODEL` picks another model (e.g. claude-haiku-5-5).
    static func route(for alias: String, settings: [String: String] = Secrets.settings()) -> Route? {
        guard let key = settings["ANTHROPIC_API_KEY"] else { return nil }
        let selection = Brain.Selection(saved: UserDefaults.standard.string(forKey: "brain"),
                                        environment: settings["VESPER_BRAIN"], hasKey: true)
        guard selection.active == .api, !refusals.refused(key),
              let model = settings["VESPER_REFLEX_MODEL"] ?? model(for: alias) else { return nil }
        return Route(key: key, model: model)
    }

    /// The claude CLI's model aliases, as API model ids.
    nonisolated static func model(for alias: String) -> String? {
        if alias.hasPrefix("claude-") { return alias }
        return ["sonnet": "claude-sonnet-5-5", "haiku": "claude-haiku-5-5",
                "opus": "claude-opus-5-5", "fable": "claude-fable-5-2"][alias]
    }

    /// Thinking off, for a short JSON answer: Haiku 5.5 takes "disabled", Sonnet 5.5 refuses it
    /// and takes "between_tools" (no tools here, so no thinking at all). Others keep their default.
    nonisolated static func thinkingOff(_ model: String) -> [String: String]? {
        if model.contains("haiku-5") { return ["type": "disabled"] }
        if model == "claude-sonnet-5-5" { return ["type": "between_tools"] }
        return nil
    }

    /// The system prompt and the newest turn carry cache breakpoints: the prompt and the earlier
    /// turns are read from the cache on the next call.
    nonisolated static func body(system: String, history: [(asked: String, answered: String)], request: String,
                                 model: String, effort: String?) throws -> Data {
        var turns: [[String: Any]] = []
        for turn in history {
            turns.append(["role": "user", "content": turn.asked])
            turns.append(["role": "assistant", "content": turn.answered])
        }
        turns.append(["role": "user", "content": [["type": "text", "text": request, "cache_control": ["type": "ephemeral"]]]])
        var body: [String: Any] = [
            "model": model,
            "max_tokens": 1024,
            "system": [["type": "text", "text": system, "cache_control": ["type": "ephemeral"]]],
            "messages": turns,
        ]
        if let effort { body["output_config"] = ["effort": effort] }
        if let thinking = thinkingOff(model) { body["thinking"] = thinking }
        return try JSONSerialization.data(withJSONObject: body)
    }

    /// 401/403: the key. 400: the account (no credits) or this request's shape, which won't
    /// change by itself. 404: the model id. Everything else may work on the next turn.
    nonisolated static func permanent(_ status: Int) -> Bool {
        [400, 401, 403, 404].contains(status)
    }

    private struct Reply: Decodable {
        struct Block: Decodable { let type: String; let text: String? }
        let content: [Block]
        let stop_reason: String?
    }

    /// One turn. Logs counts and status codes only, never words.
    @concurrent
    static func send(system: String, history: [(asked: String, answered: String)], request: String,
                     route: Route, effort: String?, timeout: Double, label: String) async throws -> String {
        var http = URLRequest(url: messages, timeoutInterval: timeout)
        http.httpMethod = "POST"
        http.setValue("application/json", forHTTPHeaderField: "Content-Type")
        http.setValue(route.key, forHTTPHeaderField: "x-api-key")
        http.setValue(version, forHTTPHeaderField: "anthropic-version")
        http.httpBody = try body(system: system, history: history, request: request, model: route.model, effort: effort)
        let data: Data, response: URLResponse
        do {
            (data, response) = try await Transport.session.data(for: http)
        } catch {
            if Task.isCancelled || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            throw Failure.transient((error as? URLError)?.code == .timedOut ? "timed out" : "network")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let error = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? [String: Any]
            let message = (error?["message"] as? String ?? "").lowercased()
            var reason = "\(status) \(error?["type"] as? String ?? "")"
            if message.contains("credit balance") { reason += " (no credits)" }
            guard permanent(status) else { throw Failure.transient(reason) }
            refusals.refuse(route.key)
            throw Failure.refused(reason)
        }
        if let line = ClaudeStream.usage(data, label: "\(label) api") { Log.note(line) }
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        guard reply.stop_reason != "refusal" else { throw ServiceError.restricted }
        return reply.content.filter { $0.type == "text" }.compactMap(\.text).joined()
    }

    /// The key the API last refused. A different key in .env is tried again.
    private final class Refusals: @unchecked Sendable {
        private let lock = NSLock()
        private var key: String?
        func refuse(_ key: String) { lock.withLock { self.key = key } }
        func refused(_ key: String) -> Bool { lock.withLock { self.key == key } }
    }

    private static let refusals = Refusals()
}
