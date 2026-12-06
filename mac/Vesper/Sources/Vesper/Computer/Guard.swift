import Foundation

/// The Claude Code PreToolUse hook for Vesper's computer agent. It runs as
/// `Vesper --guard`, reads the hook event from stdin and exits 2 to refuse.
enum Guard {
    private static let names = ["whatsapp", "watsapp", "whatsap", "telegram", "telegrm", "keepcoder",
                                "व्हाट्सएप", "व्हाट्सऐप", "वॉट्सऐप", "वॉट्सएप", "टेलीग्राम"]
    private static let hosts = #"(^|[^a-z0-9])(wa\.me|wa\.link|t\.me|telegram\.me|telegram\.dog|tg://|whatsapp://)"#

    /// Literal mentions, including spellings split by spaces or punctuation
    /// ("Whats App", "tele-gram") and the apps' hosts and URL schemes.
    static func mentionsBlockedApp(_ text: String) -> Bool {
        let lower = text.lowercased()
        let collapsed = String(lower.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(Character.init))
        if names.contains(where: collapsed.contains) { return true }
        return lower.range(of: hosts, options: .regularExpression) != nil
    }

    private static let dangerous: [String] = [
        #"(^|[;&|`(\s])sudo\s"#, #"\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)[a-z]*\s+(/|~|\$home|\*|\.)(\s|/?$|/\*)"#,
        #"\bdiskutil\s+(erase|partition|zero|secure|apfs\s+delete)"#, #"\bmkfs\b"#, #"\bdd\s+if="#,
        #"\b(shutdown|reboot|halt)\b"#, #"\bcsrutil\b"#, #"\btccutil\b"#, #"\bnvram\b"#,
        #"\bsecurity\s+(delete|dump-keychain|find-generic-password|find-internet-password|export)"#,
        #"\|\s*(sh|bash|zsh|python3?)\b"#, #"\blaunchctl\s+(bootout|remove|unload)"#,
        #"\bchmod\s+-r\s+777"#, #"\bfdesetup\b"#, #"\bspctl\s+--master-disable"#
    ]

    /// Irreversible system-level commands Vesper never runs on a spoken word.
    static func dangerousCommand(_ command: String) -> Bool {
        let lower = command.lowercased()
        return dangerous.contains { lower.range(of: $0, options: .regularExpression) != nil }
    }

    /// nil allows the call. Otherwise the reason Claude sees.
    static func verdict(tool: String, input: [String: Any]) -> String? {
        let data = (try? JSONSerialization.data(withJSONObject: input)) ?? Data()
        // JSON escapes "/" as "\/", which would hide tg:// and wa.me/ links.
        let text = (String(data: data, encoding: .utf8) ?? "").replacingOccurrences(of: "\\/", with: "/") + " " + tool
        if mentionsBlockedApp(text) {
            return "Blocked by Vesper: WhatsApp and Telegram are off limits. Don't open, read, search or control them in any way, and tell the user you can't."
        }
        if tool == "Bash", let command = input["command"] as? String, dangerousCommand(command) {
            return "Blocked by Vesper: this command can't be undone or changes system security. Tell the user what you wanted to run and why, and stop."
        }
        return nil
    }

    static func run() -> Never {
        let data = FileHandle.standardInput.readDataToEndOfFile()
        guard let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            FileHandle.standardError.write(Data("Blocked by Vesper: unreadable tool call.".utf8))
            exit(2)
        }
        let tool = event["tool_name"] as? String ?? ""
        let input = event["tool_input"] as? [String: Any] ?? [:]
        if let reason = verdict(tool: tool, input: input) {
            FileHandle.standardError.write(Data(reason.utf8))
            exit(2)
        }
        exit(0)
    }
}
