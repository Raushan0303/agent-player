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
        if DryRun.on, DryRun.agentTools.contains(tool) {
            return "Dry run: Vesper is being tested, so \(tool) is off. Say what you would have done instead."
        }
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
        if let reason = peerVerdict(tool: tool, input: input) {
            FileHandle.standardError.write(Data(reason.utf8))
            exit(2)
        }
        exit(0)
    }

    /// Who a call messages: a session's name for SendMessage, "#project" for a project's coordinator.
    /// nil for every other tool.
    static func peerTarget(tool: String, input: [String: Any]) -> String? {
        switch tool {
        case "SendMessage": return input["to"] as? String ?? ""
        case "mcp__mac__project": return "#" + ((input["project"] as? String) ?? "").trimmingCharacters(in: CharacterSet(charactersIn: " #"))
        default: return nil
        }
    }

    /// A message to another Claude session, or to a project, goes only after Vesper's four-second cancel ran out on
    /// screen: the app writes the verdict when it sees the call (PeerSend). nil sends it.
    static func peerVerdict(tool: String, input: [String: Any], wait: Double = 12) -> String? {
        guard let to = peerTarget(tool: tool, input: input) else { return nil }
        // An empty message only asks to hear when that session goes idle: nothing is delivered.
        guard let message = input["message"] as? String, firstText(message) != nil else { return nil }
        switch PeerSend.await(key: PeerSend.key(to: to, message: message), timeout: wait) {
        case .allow?: return nil
        case .unknown? where to.hasPrefix("#"):
            return "Blocked by Vesper: no project is named \"\(to.dropFirst())\". Use a project name as Vesper Core's Projects page shows it."
        case .unknown?:
            return "Blocked by Vesper: no live session is named \"\(to)\". Use a name exactly as mcp__mac__sessions lists it."
        case .busy?:
            return "Another message was counting down on the user's screen. Send this one again in a few seconds."
        case .deny?:
            return "The user cancelled this message during Vesper's four-second cancel. Don't send it again unless they ask."
        case nil:
            return "Vesper couldn't show this message to the user for its four-second cancel, so it wasn't sent. Tell the user."
        }
    }
}
