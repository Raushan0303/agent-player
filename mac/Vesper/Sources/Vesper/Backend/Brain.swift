import Foundation

/// One planner shared by push-to-talk and hands-free conversations.
enum Brain {
    enum Choice: String, CaseIterable, Sendable {
        case api, max
        var title: String { self == .api ? "Claude API (key)" : "Claude Max (subscription)" }
    }

    struct Selection: Equatable, Sendable {
        let active: Choice
        let missingKey: Bool

        init(saved: String?, environment: String?, hasKey: Bool) {
            let requested = [saved, environment].compactMap { $0.flatMap(Choice.init(rawValue:)) }.first
                ?? (hasKey ? .api : .max)
            missingKey = requested == .api && !hasKey
            active = missingKey ? .max : requested
        }
    }

    enum Route: Sendable {
        case api(key: String, model: String)
        case max(path: String, model: String)

        var name: String {
            switch self {
            case .api(_, let model): "api \(model)"
            case .max: "max (warm claude)"
            }
        }
    }

    static let defaultModel = "claude-haiku-5-5"

    struct Configuration {
        let selection: Selection
        let route: Route?

        init() {
            let settings = Secrets.settings()
            let key = settings["ANTHROPIC_API_KEY"]
            selection = Selection(saved: UserDefaults.standard.string(forKey: "brain"),
                                  environment: settings["VESPER_BRAIN"], hasKey: key != nil)
            if selection.active == .api, let key {
                route = .api(key: key, model: settings["VESPER_MODEL"] ?? defaultModel)
            } else {
                let home = FileManager.default.homeDirectoryForCurrentUser.path
                let candidates = [home + "/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]
                route = candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) })
                    .map { .max(path: $0, model: settings["VESPER_CLI_MODEL"] ?? "haiku") }
            }
        }
    }

    static func plan(_ request: String, via route: Route) async throws -> Plan {
        try Task.checkCancellation()
        switch route {
        case .api(let key, let model):
            return try await callAPI(request, key: key, model: model, fallbacks: supportsFallbacks(model))
        case .max(let path, let model):
            do {
                return try await WarmClaude.shared.plan(request, path: path, model: model)
            } catch {
                try Task.checkCancellation()
                if error is CancellationError { throw error }
                Log.note("warm claude failed, using one-shot fallback")
                return try await runCLI(path, model: model, input: Orchestrator.system + "\n\n" + request)
            }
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
        // Haiku thinks by default; a plan this small is ready sooner without it.
        if model.contains("haiku") { body["thinking"] = ["type": "disabled"] }
        return try JSONSerialization.data(withJSONObject: body)
    }

    /// Opens the connection to the API while they are still talking, so the first
    /// plan doesn't pay for the TLS handshake. Listing models is free.
    @concurrent
    static func warm(_ route: Route) async {
        if case .max(let path, let model) = route {
            await WarmClaude.shared.warm(path: path, model: model)
            return
        }
        guard case .api(let key, _) = route else { return }
        var http = URLRequest(url: URL(string: "https://api.anthropic.com/v1/models?limit=1")!, timeoutInterval: 10)
        http.setValue(key, forHTTPHeaderField: "x-api-key")
        http.setValue("2026-10-21", forHTTPHeaderField: "anthropic-version")
        _ = try? await Transport.session.data(for: http)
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

    static var childEnvironment: [String: String] {
        var environment = ProcessInfo.processInfo.environment
        environment["AGENT_PLAYER_CHILD"] = "1"
        environment.removeValue(forKey: "ANTHROPIC_API_KEY")
        return environment
    }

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
                             "--no-session-persistence", "--json-schema", Orchestrator.schema,
                             // No MCP servers, plugins, hooks or skills: 1.5 s less to start.
                             "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands"]
        process.environment = childEnvironment
        process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        let stdin = Pipe(), stdout = Pipe()
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        let deadline = Task.detached {
            do { try await Task.sleep(for: .seconds(30)) } catch { return }
            if running.process.isRunning { running.process.terminate() }
        }
        defer { deadline.cancel() }
        let output: Data = try await withTaskCancellationHandler {
            try Task.checkCancellation()
            try process.run()
            defer { if process.isRunning { process.terminate() } }
            try Task.checkCancellation()
            try stdin.fileHandleForWriting.write(contentsOf: Data(input.utf8))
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
