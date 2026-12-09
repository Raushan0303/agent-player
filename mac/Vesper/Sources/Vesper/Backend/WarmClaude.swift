import Foundation

enum ClaudeStream {
    static func userLine(_ text: String) throws -> Data {
        var data = try JSONSerialization.data(withJSONObject: [
            "type": "user", "message": ["role": "user", "content": text]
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
        func count(_ key: String) -> Int { (usage[key] as? NSNumber)?.intValue ?? 0 }
        let cached = count("cache_read_input_tokens")
        let input = count("input_tokens") + count("cache_creation_input_tokens") + cached
        func short(_ n: Int) -> String { n < 1000 ? "\(n)" : String(format: "%.1fk", Double(n) / 1000) }
        return "tokens: \(label) \(short(input)) in (\(short(cached)) cached), \(short(count("output_tokens"))) out"
    }
}

/// One warm `claude -p` process per prompt: the planner, and the reflex that turns an
/// instruction into direct actions. A turn costs one model call, not a process start.
actor WarmClaude {
    static let shared = WarmClaude(system: Orchestrator.system + "\nReply with only the JSON object, no other text.",
                                   label: "planner") { (try? Orchestrator.decode($0)) != nil }

    private let system: String
    private let effort: String?
    private let label: String
    private let valid: @Sendable (String) -> Bool
    private let timeout: Double

    init(system: String, effort: String? = nil, label: String, timeout: Double = 30,
         valid: @escaping @Sendable (String) -> Bool) {
        self.timeout = timeout
        self.system = system
        self.effort = effort
        self.label = label
        self.valid = valid
    }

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
        if configuration?.path == path, configuration?.model == model, child?.process.isRunning == true { return }
        configuration = (path, model)
        replace()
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
        // The app supersedes the previous turn. Its cancellation handler may still be queued.
        if let previous = pending { cancel(previous.id) }
        warm(path: path, model: model)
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
        retire(CancellationError())
    }
}
