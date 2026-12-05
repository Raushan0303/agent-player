import Foundation

/// The model behind Vesper's actions. With ANTHROPIC_API_KEY in agent-player/.env it
/// calls the Claude API directly (fastest); otherwise it runs the local `claude` CLI
/// on the user's own Claude login. One call per spoken turn, never in a loop.
enum Brain {
    enum Route: Sendable {
        case api(key: String, model: String)
        case cli(path: String, model: String)

        var name: String {
            switch self {
            case .api(_, let model): "api \(model)"
            case .cli(_, let model): "cli \(model)"
            }
        }
    }

    static let defaultModel = "claude-opus-5-5"

    @concurrent
    static func route() async -> Route? {
        if let key = await Secrets.value("ANTHROPIC_API_KEY") {
            return .api(key: key, model: await Secrets.value("VESPER_MODEL") ?? defaultModel)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [home + "/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]
        guard let path = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }) else {
            return nil
        }
        return .cli(path: path, model: await Secrets.value("VESPER_CLI_MODEL") ?? "haiku")
    }

    static func plan(_ request: String, via route: Route) async throws -> Plan {
        let started = Date()
        defer { Log.note("plan via \(route.name) in \(String(format: "%.1f", Date().timeIntervalSince(started))) s") }
        switch route {
        case .api(let key, let model):
            return try await callAPI(request, key: key, model: model, fallbacks: supportsFallbacks(model))
        case .cli(let path, let model):
            return try await runCLI(path, model: model, input: Orchestrator.system + "\n\n" + request)
        }
    }

    // MARK: Claude API (raw HTTP: Swift has no official SDK)

    /// Server-side refusal fallbacks exist for the Opus, Sonnet and Fable lines, not Haiku.
    nonisolated static func supportsFallbacks(_ model: String) -> Bool {
        ["opus", "sonnet", "fable"].contains { model.contains($0) }
    }

    nonisolated static func body(_ request: String, model: String, fallbacks: Bool) throws -> Data {
        let schema = try JSONSerialization.jsonObject(with: Data(Orchestrator.schema.utf8))
        var body: [String: Any] = [
            "model": model,
            "max_tokens": 4000,
            "system": Orchestrator.system,
            "output_config": ["effort": "low", "format": ["type": "json_schema", "schema": schema]],
            "messages": [["role": "user", "content": request]],
        ]
        if fallbacks { body["fallbacks"] = "default" }
        return try JSONSerialization.data(withJSONObject: body)
    }

    private struct Reply: Decodable {
        struct Block: Decodable { let type: String; let text: String? }
        let content: [Block]
        let stop_reason: String?
    }

    @concurrent
    private static func callAPI(_ request: String, key: String, model: String, fallbacks: Bool) async throws -> Plan {
        var http = URLRequest(url: URL(string: "https://api.anthropic.com/v1/messages")!, timeoutInterval: 30)
        http.httpMethod = "POST"
        http.setValue("application/json", forHTTPHeaderField: "Content-Type")
        http.setValue(key, forHTTPHeaderField: "x-api-key")
        http.setValue("2026-10-21", forHTTPHeaderField: "anthropic-version")
        if fallbacks { http.setValue("server-side-fallback-2026-07-01", forHTTPHeaderField: "anthropic-beta") }
        http.httpBody = try body(request, model: model, fallbacks: fallbacks)
        let (data, response) = try await Transport.session.data(for: http)
        if fallbacks, (response as? HTTPURLResponse)?.statusCode == 400 {
            Log.note("api 400 with fallbacks; retrying without them")
            return try await callAPI(request, key: key, model: model, fallbacks: false)
        }
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            Log.note("api error \((response as? HTTPURLResponse)?.statusCode ?? 0)")
            throw ServiceError.status(502)
        }
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        guard reply.stop_reason != "refusal" else { throw ServiceError.restricted }
        return try Orchestrator.decode(reply.content.compactMap(\.text).joined())
    }

    // MARK: claude CLI (no key needed; slower)

    private final class Running: @unchecked Sendable {
        let process = Process()
    }

    private struct CLIResult: Decodable {
        let structured_output: Plan?
        let result: String?
    }

    @concurrent
    private static func runCLI(_ path: String, model: String, input: String) async throws -> Plan {
        let running = Running()
        let process = running.process
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = ["-p", "Follow the instructions on stdin. Reply with the JSON only.",
                             "--model", model, "--output-format", "json", "--tools", "",
                             "--no-session-persistence", "--json-schema", Orchestrator.schema]
        var environment = ProcessInfo.processInfo.environment
        environment["AGENT_PLAYER_CHILD"] = "1" // Agent Player must not list this run as a session.
        process.environment = environment
        process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        let stdin = Pipe(), stdout = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        let deadline = Task.detached {
            try? await Task.sleep(for: .seconds(60))
            if running.process.isRunning { running.process.terminate() }
        }
        defer { deadline.cancel() }
        let output: Data = try await withTaskCancellationHandler {
            try process.run()
            stdin.fileHandleForWriting.write(Data(input.utf8))
            try? stdin.fileHandleForWriting.close()
            let data = stdout.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return data
        } onCancel: {
            if running.process.isRunning { running.process.terminate() }
        }
        try Task.checkCancellation()
        guard process.terminationStatus == 0 else {
            Log.note("claude cli exited \(process.terminationStatus)")
            throw ServiceError.status(502)
        }
        let result = try JSONDecoder().decode(CLIResult.self, from: output)
        if let plan = result.structured_output { return plan }
        return try Orchestrator.decode(result.result ?? "")
    }
}
