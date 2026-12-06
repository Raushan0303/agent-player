import ApplicationServices
import Foundation

/// `open -n Vesper.app --args --agent-test "settings khol ||| haan kar do" out.txt`:
/// requests (split on |||) to the computer agent in one conversation, with each
/// step, the spoken reply and the timing written to out.txt.
@MainActor
enum AgentTest {
    private final class Steps: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [String] = []
        let start = Date()
        func add(_ text: String) {
            lock.lock(); defer { lock.unlock() }
            lines.append(String(format: "%6.1fs  ", Date().timeIntervalSince(start)) + text)
        }
        var all: [String] { lock.lock(); defer { lock.unlock() }; return lines }
    }

    static func run(_ requests: String, writingTo path: String) async -> Bool {
        let steps = Steps()
        var ok = true
        if let configuration = ComputerAgent.Configuration() {
            steps.add("model \(configuration.model), effort \(configuration.effort), accessibility \(AXIsProcessTrusted())")
            await ComputerAgent.shared.warm(configuration)
            for request in requests.components(separatedBy: "|||").map({ $0.trimmingCharacters(in: .whitespaces) }) {
                steps.add("USER: \(request)")
                do {
                    let reply = try await ComputerAgent.shared.run(request) { steps.add("  step: \($0)") }
                    steps.add("VESPER: \(reply)")
                } catch {
                    steps.add("FAILED: \(error)")
                    ok = false
                }
            }
            await ComputerAgent.shared.shutdown()
        } else {
            steps.add("claude CLI not found")
            ok = false
        }
        try? steps.all.joined(separator: "\n").appending("\n").write(toFile: path, atomically: true, encoding: .utf8)
        return ok
    }
}
