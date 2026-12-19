import Foundation

enum ClaudeStream {
    static func userLine(_ text: String) throws -> Data {
        var data = try JSONSerialization.data(withJSONObject: [
            "type": "user", "message": ["role": "user", "content": text]
        ])
        data.append(10)
        return data
    }

    /// The words with a picture before them (the screen as the user saw it), as one user message.
    static func userLine(_ text: String, jpeg: Data?) throws -> Data {
        guard let jpeg else { return try userLine(text) }
        var data = try JSONSerialization.data(withJSONObject: [
            "type": "user", "message": ["role": "user", "content": [
                ["type": "image", "source": ["type": "base64", "media_type": "image/jpeg", "data": jpeg.base64EncodedString()]],
                ["type": "text", "text": text],
            ] as [[String: Any]]]
        ])
        data.append(10)
        return data
    }

    /// Intermediate events include partial assistant text. Only a successful result ends a turn.
    static func result(_ line: String) throws -> String? {
        guard let event = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              event["type"] as? String == "result" else { return nil }
        guard event["subtype"] as? String == "success", let reply = event["result"] as? String else {
            throw ServiceError.invalidResponse
        }
        return reply
    }

    /// "tokens: reflex 2.1k in (1.8k cached), 42 out" for a finished turn: counts only, never words.
    static func usage(_ line: String, label: String) -> String? {
        guard line.contains("\"usage\""),
              let event = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              event["type"] as? String == "result", let usage = event["usage"] as? [String: Any] else { return nil }
        return summary(usage, label: label)
    }

    /// The same line for a Claude API reply.
    static func usage(_ reply: Data, label: String) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: reply) as? [String: Any],
              let usage = object["usage"] as? [String: Any] else { return nil }
        return summary(usage, label: label)
    }

    private static func summary(_ usage: [String: Any], label: String) -> String {
        func count(_ key: String) -> Int { (usage[key] as? NSNumber)?.intValue ?? 0 }
        let cached = count("cache_read_input_tokens")
        let input = count("input_tokens") + count("cache_creation_input_tokens") + cached
        func short(_ n: Int) -> String { n < 1000 ? "\(n)" : String(format: "%.1fk", Double(n) / 1000) }
        return "tokens: \(label) \(short(input)) in (\(short(cached)) cached), \(short(count("output_tokens"))) out"
    }
}

/// One warm `claude -p` process per prompt: the planner, and the reflex that turns an
/// instruction into direct actions. A turn costs one model call, not a process start.
/// With an API key (ClaudeAPI.route) a turn goes to the Claude API instead and the process
/// is started only when a call fails.
actor WarmClaude {
    static let shared = WarmClaude(system: Orchestrator.system + "\nReply with only the JSON object, no other text.",
                                   label: "planner") { (try? Orchestrator.decode($0)) != nil }

    private let system: String
    private let effort: String?
    private let label: String
    private let valid: @Sendable (String) -> Bool
    private let timeout: Double
    /// Earlier turns the API sees, as the warm process would ("isme 2 aur jod" needs the sum).
    private let memory: Int
    /// Groq first (GroqAPI.route), Claude when it fails: the reflex's speed path.
    private let fast: Bool

    init(system: String, effort: String? = nil, label: String, timeout: Double = 30, memory: Int = 0,
         fast: Bool = false, valid: @escaping @Sendable (String) -> Bool) {
        self.fast = fast
        self.timeout = timeout
        self.system = system
        self.effort = effort
        self.label = label
        self.memory = memory
        self.valid = valid
    }

    private var exchanges: [(asked: String, answered: String)] = []
    private var direct: Task<String, Error>?
    private var directModel: String?

    private struct Child {
        let process: Process
        let input: FileHandle
        let reader: Task<Void, Never>

        func stop() {
            reader.cancel()
            if process.isRunning { process.terminate() }
            try? input.close()
        }
    }

    private struct Turn {
        let id: UUID
        let reply: CheckedContinuation<String, Error>
        let deadline: Task<Void, Never>
    }

    private var child: Child?
    private var pending: Turn?
    private var turns = 0
    private var configuration: (path: String, model: String)?
    private var generation = UUID()
    private var retry: Task<Void, Never>?

    func warm(path: String, model: String) {
        if ClaudeAPI.route(for: model) != nil {
            // The API answers; an idle process would only hold about 130 MB.
            configuration = (path, model)
            park()
            return
        }
        launch(path: path, model: model)
    }

    private func launch(path: String, model: String) {
        if configuration?.path == path, configuration?.model == model, child?.process.isRunning == true { return }
        configuration = (path, model)
        replace()
    }

    private func park() {
        guard pending == nil, child != nil else { return }
        retry?.cancel()
        generation = UUID()
        child?.stop()
        child = nil
    }

    /// Launch before retiring a healthy child. All stdout is scoped to that child's generation.
    func replace() {
        guard let (path, model) = configuration, pending == nil else { return }
        retry?.cancel()
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = ["-p", "--input-format", "stream-json", "--output-format", "stream-json",
                             "--verbose", "--model", model, "--tools", "", "--no-session-persistence",
                             "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
                             "--system-prompt", system] + (effort.map { ["--effort", $0] } ?? [])
        process.environment = Brain.childEnvironment
        process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        // A child can exit between isRunning and write. Report EPIPE to the turn
        // without delivering SIGPIPE to the Mac app.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        process.standardInput = input
        process.standardOutput = output
        process.standardError = Log.childErrors
        do { try process.run() } catch {
            Log.note("warm claude (\(label)) could not start")
            scheduleRetry()
            return
        }

        let token = UUID(), stdout = output.fileHandleForReading, label = label
        let reader = Task.detached { [weak self] in
            do {
                for await line in PipeLines.stream(stdout) {
                    try Task.checkCancellation()
                    if Log.file != nil { Log.note("\(label) line: \(line.prefix(300))") }
                    if let usage = ClaudeStream.usage(line, label: label) { Log.note(usage) }
                    if let reply = try ClaudeStream.result(line) {
                        await self?.received(reply, from: token)
                    }
                }
            } catch { /* EOF, stream errors and error results retire this child. */ }
            if !Task.isCancelled { await self?.lost(token) }
        }
        let old = child
        generation = token
        turns = 0
        child = Child(process: process, input: input.fileHandleForWriting, reader: reader)
        old?.stop()
    }

    func plan(_ request: String, path: String, model: String) async throws -> Plan {
        try Orchestrator.decode(try await ask(request, path: path, model: model))
    }

    /// The reply text of one turn, already checked to be the shape this prompt asks for.
    func ask(_ request: String, path: String, model: String) async throws -> String {
        try Task.checkCancellation()
        if fast, let route = GroqAPI.route() {
            do {
                return try await askGroq(request, route: route)
            } catch let failure as ClaudeAPI.Failure {
                try Task.checkCancellation()
                Log.note("\(label): groq \(failure.reason), Claude takes this turn")
            } catch {
                try Task.checkCancellation()
                Log.note("\(label): groq reply not usable, Claude takes this turn")
            }
        }
        if let route = ClaudeAPI.route(for: model) {
            do {
                return try await askAPI(request, route: route)
            } catch let failure as ClaudeAPI.Failure {
                try Task.checkCancellation()
                if case .refused = failure { Log.note("\(label): claude api refused (\(failure.reason)), warm claude from now on") }
                else { Log.note("\(label): claude api \(failure.reason), warm claude takes this turn") }
            }
        }
        // The app supersedes the previous turn. Its cancellation handler may still be queued.
        if let previous = pending { cancel(previous.id) }
        launch(path: path, model: model)
        guard let child, child.process.isRunning else { throw ServiceError.unavailable }
        let line = try ClaudeStream.userLine(request)
        let id = UUID()
        let token = generation
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let deadline = Task {
                    do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
                    if pending?.id == id { lost(token) }
                }
                pending = Turn(id: id, reply: continuation, deadline: deadline)
                // A blocked pipe must never prevent cancellation or timeout.
                DispatchQueue.global(qos: .userInitiated).async { [input = child.input] in
                    do { try input.write(contentsOf: line) }
                    catch { Task { await self.lost(token) } }
                }
            }
        } onCancel: {
            Task { await self.cancel(id) }
        }
    }

    /// Groq's turn. Short timeout: Claude is the fallback, so a slow Groq must not cost more
    /// than Claude would have.
    private func askGroq(_ request: String, route: GroqAPI.Route) async throws -> String {
        groq?.cancel()
        let history = exchanges, system = system, label = label
        let call = Task { try await GroqAPI.send(system: system, history: history, request: request, route: route,
                                                 timeout: 2.5, label: label) }
        groq = call
        let text = try await withTaskCancellationHandler { try await call.value } onCancel: { call.cancel() }
        guard valid(text) else { throw ServiceError.invalidResponse }
        if memory > 0 {
            exchanges.append((request, text))
            if exchanges.count > memory { exchanges.removeFirst(exchanges.count - memory) }
        }
        return text
    }

    private var groq: Task<String, Error>?

    /// A new turn replaces the one in flight, which costs nothing here: no process restarts.
    private func askAPI(_ request: String, route: ClaudeAPI.Route) async throws -> String {
        if directModel != route.model {
            directModel = route.model
            exchanges.removeAll()
            Log.note("\(label): claude api \(route.model)")
        }
        direct?.cancel()
        let history = exchanges, system = system, effort = effort, timeout = timeout, label = label
        let call = Task {
            try await ClaudeAPI.send(system: system, history: history, request: request, route: route,
                                     effort: effort, timeout: timeout, label: label)
        }
        direct = call
        let text = try await withTaskCancellationHandler { try await call.value } onCancel: { call.cancel() }
        guard valid(text) else { throw ServiceError.invalidResponse }
        if memory > 0 {
            exchanges.append((request, text))
            if exchanges.count > memory { exchanges.removeFirst(exchanges.count - memory) }
        }
        return text
    }

    private func received(_ text: String, from token: UUID) {
        guard token == generation, let turn = pending else { return }
        guard valid(text) else { lost(token); return }
        pending = nil
        turn.deadline.cancel()
        turn.reply.resume(returning: text)
        turns += 1
        if turns >= 12 { replace() }
    }

    private func cancel(_ id: UUID) {
        guard pending?.id == id else { return }
        retire(CancellationError())
        replace()
    }

    private func lost(_ token: UUID) {
        guard token == generation else { return }
        let wasBusy = pending != nil
        retire(ServiceError.unavailable)
        if wasBusy { replace() } else { scheduleRetry() }
    }

    private func scheduleRetry() {
        // A broken installation shouldn't spin up an unbounded succession of processes.
        retry = Task {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            replace()
        }
    }

    private func retire(_ error: Error) {
        generation = UUID()
        pending?.deadline.cancel()
        pending?.reply.resume(throwing: error)
        pending = nil
        child?.stop()
        child = nil
    }

    func stop() {
        configuration = nil
        retry?.cancel()
        direct?.cancel()
        exchanges.removeAll()
        retire(CancellationError())
    }
}
