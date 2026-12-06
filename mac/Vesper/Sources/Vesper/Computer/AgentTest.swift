import AppKit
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
        if requests.hasPrefix("!tree") {
            // `--agent-test "!tree System Settings" out.txt`: what read_window sees.
            let app = String(requests.dropFirst(5)).trimmingCharacters(in: .whitespaces)
            let appName = app.hasPrefix("!") ? String(app.dropFirst()).trimmingCharacters(in: .whitespaces) : app
            if let running = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == appName }) {
                running.activate()
                try? await Task.sleep(for: .milliseconds(600))
            }
            let tools = MacTools()
            let text = (requests.hasPrefix("!tree!") ? try? tools.raw(app: String(app.dropFirst()).trimmingCharacters(in: .whitespaces))
                        : try? tools.tree(app: app.isEmpty ? nil : app, query: nil)) ?? "read failed"
            try? text.write(toFile: path, atomically: true, encoding: .utf8)
            return true
        }
        if let configuration = ComputerAgent.Configuration() {
            steps.add("model \(configuration.model), effort \(configuration.effort), accessibility \(AXIsProcessTrusted())")
            await ComputerAgent.shared.warm(configuration)
            for request in requests.components(separatedBy: "|||").map({ $0.trimmingCharacters(in: .whitespaces) }) {
                if request.hasPrefix("!wait") {
                    try? await Task.sleep(for: .seconds(Double(request.dropFirst(5).trimmingCharacters(in: .whitespaces)) ?? 5))
                    steps.add("(waited)")
                    continue
                }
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
