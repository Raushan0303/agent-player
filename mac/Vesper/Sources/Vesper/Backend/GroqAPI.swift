import Foundation

/// The fast path for the reflex: openai/gpt-oss-120b on Groq when GROQ_API_KEY is in
/// agent-player/.env. Measured 2026-12-18 on the reflex prompt: whole reply ~0.55–0.7 s, against
/// 1.3–1.5 s for Sonnet 5.5's first token. Claude stays the fallback for every failure, so a
/// rate limit or an outage only makes a turn slower, never lost.
/// `VESPER_FAST_MODEL` picks another Groq model; `VESPER_FAST_MODEL=off` turns Groq off.
enum GroqAPI {
    struct Route: Equatable, Sendable {
        let key: String
        let model: String
    }

    static let defaultModel = "openai/gpt-oss-120b"
    private static let completions = URL(string: "https://api.groq.com/openai/v1/chat/completions")!

    /// Read from .env each turn, like ClaudeAPI. Nil without a key, when turned off, or while
    /// Groq has said to wait (rate limit).
    static func route(settings: [String: String] = Secrets.settings(), at time: Date = Date()) -> Route? {
        guard let key = settings["GROQ_API_KEY"], !key.isEmpty else { return nil }
        let model = settings["VESPER_FAST_MODEL"] ?? defaultModel
        guard model.lowercased() != "off", !cooldown.active(at: time) else { return nil }
        return Route(key: key, model: model)
    }

    /// One turn, whole reply (the JSON is short: streaming saved ~30 ms in the measurement).
    /// Logs counts and status codes only, never words.
    @concurrent
    static func send(system: String, history: [(asked: String, answered: String)], request: String,
                     route: Route, timeout: Double, label: String) async throws -> String {
        var http = URLRequest(url: completions, timeoutInterval: timeout)
        http.httpMethod = "POST"
        http.setValue("application/json", forHTTPHeaderField: "Content-Type")
        http.setValue("Bearer \(route.key)", forHTTPHeaderField: "Authorization")
        http.httpBody = try body(system: system, history: history, request: request, model: route.model)
        let data: Data, response: URLResponse
        do {
            (data, response) = try await Transport.session.data(for: http)
        } catch {
            if Task.isCancelled || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            throw ClaudeAPI.Failure.transient((error as? URLError)?.code == .timedOut ? "timed out" : "network")
        }
        let reply = response as? HTTPURLResponse
        let status = reply?.statusCode ?? 0
        guard status == 200 else {
            if status == 429 || status == 401 || status == 403 {
                // 429: wait as long as Groq says (tokens a minute, requests a day). A refused key
                // waits ten minutes: .env may be fixed while Vesper runs.
                let seconds = status == 429 ? waitSeconds(reply) : 600
                cooldown.set(until: Date().addingTimeInterval(seconds))
                throw ClaudeAPI.Failure.transient("\(status), Claude for the next \(Int(seconds)) s")
            }
            throw ClaudeAPI.Failure.transient("\(status)")
        }
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let choices = object["choices"] as? [[String: Any]],
              let message = choices.first?["message"] as? [String: Any],
              let text = message["content"] as? String, !text.isEmpty else {
            throw ClaudeAPI.Failure.transient("empty reply")
        }
        if let usage = object["usage"] as? [String: Any] {
            func count(_ key: String) -> Int { (usage[key] as? NSNumber)?.intValue ?? 0 }
            func short(_ n: Int) -> String { n < 1000 ? "\(n)" : String(format: "%.1fk", Double(n) / 1000) }
            Log.note("tokens: \(label) groq \(short(count("prompt_tokens"))) in, \(short(count("completion_tokens"))) out")
        }
        return text
    }

    nonisolated static func body(system: String, history: [(asked: String, answered: String)], request: String,
                                 model: String) throws -> Data {
        var messages: [[String: Any]] = [["role": "system", "content": system]]
        for turn in history {
            messages.append(["role": "user", "content": turn.asked])
            messages.append(["role": "assistant", "content": turn.answered])
        }
        messages.append(["role": "user", "content": request])
        var body: [String: Any] = [
            "model": model,
            "messages": messages,
            "temperature": 0,
            // Reasoning tokens count here too: 400 leaves room for low reasoning and the JSON.
            "max_completion_tokens": 400,
        ]
        if model.hasPrefix("openai/gpt-oss") {
            body["reasoning_effort"] = "low"
            body["include_reasoning"] = false
        }
        return try JSONSerialization.data(withJSONObject: body)
    }

    /// "retry-after" in seconds, else the sooner reset of tokens or requests ("2m59.56s", "690ms").
    nonisolated static func waitSeconds(_ response: HTTPURLResponse?) -> Double {
        if let after = response?.value(forHTTPHeaderField: "retry-after").flatMap(Double.init) { return max(1, after) }
        let resets = ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"].compactMap {
            response?.value(forHTTPHeaderField: $0).flatMap(duration)
        }
        return max(1, min(resets.min() ?? 30, 3600))
    }

    /// Groq's reset format: "1h2m3.5s", "2m59.56s", "690ms", "7.66s".
    nonisolated static func duration(_ text: String) -> Double? {
        var total = 0.0, number = "", matched = false
        var index = text.startIndex
        while index < text.endIndex {
            let character = text[index]
            if character.isNumber || character == "." { number.append(character); index = text.index(after: index); continue }
            guard let value = Double(number) else { return nil }
            let rest = text[index...]
            if rest.hasPrefix("ms") { total += value / 1000; index = text.index(index, offsetBy: 2) }
            else if character == "h" { total += value * 3600; index = text.index(after: index) }
            else if character == "m" { total += value * 60; index = text.index(after: index) }
            else if character == "s" { total += value; index = text.index(after: index) }
            else { return nil }
            number = ""
            matched = true
        }
        return matched && number.isEmpty ? total : nil
    }

    private final class Cooldown: @unchecked Sendable {
        private let lock = NSLock()
        private var until: Date?
        func set(until date: Date) { lock.withLock { until = max(until ?? date, date) } }
        func active(at time: Date) -> Bool { lock.withLock { until.map { time < $0 } ?? false } }
    }

    private static let cooldown = Cooldown()
}
