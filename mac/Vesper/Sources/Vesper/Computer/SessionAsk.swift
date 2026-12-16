import Foundation

/// "user-apis se pooch ki Meta wala kyon karwa raha hai", in the background, read-only (plan
/// mode), answered in the words Vesper speaks. The user's rule (2026-12-18): a session that is idle,
/// its work done, is asked itself (`--resume`), so the question and answer stay in its history; one
/// still working, stalled or waiting on a permission is never disturbed: a copy of it answers
/// (`--fork-session`, never saved), knowing everything it knows. Nothing comes to the front either
/// way; instructions still go into its live tab (LiveSession).
enum SessionAsk {
    /// Its turn is over and nothing waits on the user: the session itself can take the question.
    static func askInPlace(status: String?, permission: Bool) -> Bool {
        !permission && ["waiting", "idle"].contains(status?.lowercased() ?? "")
    }

    static let timeout: Double = 150

    static func prompt(_ question: String) -> String {
        """
        The user is asking you this through Vesper, their voice assistant, while they do other work: \
        \(question)

        Answer from what you know of this work. Look at files only if you must; change nothing. \
        Your answer is spoken aloud to the user as it is: 1 to 3 short sentences, under 60 words, \
        in natural spoken Hinglish, every Hindi word in Devanagari and English words (names, apps, \
        tech terms) in English letters. Say plainly what is left for the user to do, if anything. \
        No markdown, lists, code, file paths or URLs.
        """
    }

    static func arguments(_ question: String, session id: String, inPlace: Bool) -> [String] {
        ["-p", prompt(question), "--resume", id]
            + (inPlace ? [] : ["--fork-session", "--no-session-persistence"])
            + ["--permission-mode", "plan", "--output-format", "json", "--max-turns", "8", "--strict-mcp-config"]
    }

    private struct Result: Decodable { let result: String?; let is_error: Bool? }
    private final class Running: @unchecked Sendable { let process = Process() }

    /// The copy's spoken answer. Throws when it fails, times out or says nothing.
    @concurrent
    static func ask(_ question: String, session id: String, cwd: String, claude: String, inPlace: Bool) async throws -> String {
        let running = Running()
        let process = running.process
        process.executableURL = URL(fileURLWithPath: claude)
        process.arguments = arguments(question, session: id, inPlace: inPlace)
        process.environment = Brain.childEnvironment
        process.currentDirectoryURL = URL(fileURLWithPath: cwd)
        let stdout = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = stdout
        process.standardError = Log.childErrors as? FileHandle ?? FileHandle.nullDevice
        let deadline = Task.detached {
            do { try await Task.sleep(for: .seconds(timeout)) } catch { return }
            if running.process.isRunning { running.process.terminate() }
        }
        defer { deadline.cancel() }
        let output: Data = try await withTaskCancellationHandler {
            try process.run()
            defer { if process.isRunning { process.terminate() } }
            let data = stdout.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            return data
        } onCancel: {
            if running.process.isRunning { running.process.terminate() }
        }
        try Task.checkCancellation()
        guard let result = try? JSONDecoder().decode(Result.self, from: output), result.is_error != true,
              let answer = firstText(result.result) else {
            Log.note("ask: claude exited \(process.terminationStatus) without an answer")
            throw ServiceError.status(502)
        }
        return answer
    }
}
