import AppKit

/// `open -n Vesper.app --args --turn "settings khol ||| dark mode ka kya scene hai" out.txt`:
/// typed turns through the real Assistant (instant layer, planner, computer agent),
/// with the microphone off and no sound. What would be said is written to out.txt.
@MainActor
enum TurnTest {
    static func run(_ turns: String, writingTo path: String) async -> Bool {
        var lines: [String] = []
        let start = Date()
        // Written as it goes, so a hung turn still leaves a trail.
        FileManager.default.createFile(atPath: path + ".partial", contents: nil)
        let partial = FileHandle(forWritingAtPath: path + ".partial")
        func add(_ text: String) {
            let line = String(format: "%6.1fs  ", Date().timeIntervalSince(start)) + text
            lines.append(line)
            partial?.write(Data((line + "\n").utf8))
        }
        Log.mirror(to: path + ".log")
        let assistant = Assistant()
        assistant.observe = { add($0) }
        assistant.startHeadless()
        try? await Task.sleep(for: .seconds(2.5)) // sessions, app names, warm processes
        for text in turns.components(separatedBy: "|||").map({ $0.trimmingCharacters(in: .whitespaces) }) {
            add("USER: " + text)
            let began = Date()
            assistant.typed(text)
            repeat { try? await Task.sleep(for: .milliseconds(150)) }
            while !assistant.idle && Date().timeIntervalSince(began) < 90
            add(String(format: "turn over after %.1fs", Date().timeIntervalSince(began)))
            try? await Task.sleep(for: .seconds(1))
        }
        assistant.shutdown()
        try? await Task.sleep(for: .milliseconds(300))
        try? lines.joined(separator: "\n").appending("\n").write(toFile: path, atomically: true, encoding: .utf8)
        return true
    }
}
