import CryptoKit
import Foundation

/// The Claude sessions running on this Mac that can be messaged now. Claude Code registers each
/// live session in ~/.claude/sessions/<pid>.json (its name, folder, session id, idle or busy); a
/// session's name is its address for SendMessage. Vesper's computer agent is one of them, "vesper".
enum Peers {
    struct Entry: Equatable, Sendable {
        let pid: Int32
        let name: String
        let sessionID: String
        let cwd: String
        let status: String
        let startedAt: Double
    }

    static let ownName = "vesper"

    static var directory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude/sessions", isDirectory: true)
    }

    /// Live sessions only: an entry whose process has gone is skipped.
    static func live(in directory: URL = directory, alive: (Int32) -> Bool = { kill($0, 0) == 0 }) -> [Entry] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "json" }.compactMap { url in
            guard let data = try? Data(contentsOf: url), let entry = parse(data), alive(entry.pid) else { return nil }
            return entry
        }
    }

    static func parse(_ data: Data) -> Entry? {
        guard let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let pid = (o["pid"] as? NSNumber)?.int32Value, let name = firstText(o["name"] as? String),
              let sessionID = firstText(o["sessionId"] as? String), o["messagingSocketPath"] is String else { return nil }
        return Entry(pid: pid, name: name, sessionID: sessionID, cwd: o["cwd"] as? String ?? "",
                     status: o["status"] as? String ?? "", startedAt: (o["startedAt"] as? NSNumber)?.doubleValue ?? 0)
    }

    /// The live session with this name. A name with its " [ref]" still on matches too.
    static func named(_ name: String, in entries: [Entry]) -> Entry? {
        let bare = name.replacingOccurrences(of: #"\s*\[[^\]]*\]\s*$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
        return entries.first { $0.name == bare } ?? entries.first { $0.name.lowercased() == bare.lowercased() }
    }

    /// What the computer agent reads to pick a session: one line each, the sessions it can message
    /// now, the most recently active first. Agent Player knows what each one is doing.
    static func table(_ entries: [Entry], sessions: [String: Session], project: String?, now: Date = Date()) -> String {
        let wanted = firstText(project)?.lowercased()
        let rows: [(entry: Entry, session: Session?, active: Double)] = entries
            .filter { $0.name != ownName }
            .map { entry in
                let session = sessions[entry.sessionID]
                return (entry, session, session?.updatedAt ?? entry.startedAt)
            }
            .filter { row in
                // Vesper's own helpers and throwaway runs have no history in Agent Player.
                guard row.session != nil else { return false }
                guard let wanted else { return true }
                let names = [row.session?.projectName, URL(fileURLWithPath: row.entry.cwd).lastPathComponent, row.entry.name]
                return names.contains { ($0 ?? "").lowercased().contains(wanted) }
            }
            .sorted { $0.active > $1.active }
        guard !rows.isEmpty else {
            return wanted.map { "No live Claude session for \"\($0)\" can be messaged right now." }
                ?? "No live Claude session can be messaged right now."
        }
        return rows.prefix(20).map { row in
            let project = firstText(row.session?.projectName) ?? URL(fileURLWithPath: row.entry.cwd).lastPathComponent
            let doing = firstText(row.session?.current?.task, row.session?.current?.headline, row.session?.title) ?? "—"
            let state = row.entry.status == "busy" ? "working now" : "idle"
            return "\(row.entry.name) · \(project) · \(String(doing.prefix(90))) · \(state) · last active \(ago(row.active, now: now)) · folder \(row.entry.cwd)"
        }.joined(separator: "\n")
    }

    static func ago(_ ms: Double, now: Date = Date()) -> String {
        let minutes = max(0, (now.timeIntervalSince1970 * 1000 - ms) / 60_000)
        if minutes < 1 { return "just now" }
        if minutes < 60 { return "\(Int(minutes)) min ago" }
        if minutes < 48 * 60 { return "\(Int(minutes / 60)) h ago" }
        return "\(Int(minutes / 1440)) days ago"
    }

    /// Waits for a session to finish what it is doing: back to idle after being busy, or idle for a
    /// moment after a message went in. A reply it sends arrives with the next tool result.
    static func waitUntilIdle(_ name: String, seconds: Double) async -> String {
        let end = Date().addingTimeInterval(min(max(seconds, 5), 90))
        var sawBusy = false
        var idleSince: Date?
        while Date() < end {
            guard let entry = named(name, in: live()) else { return "\(name) isn't running any more." }
            if entry.status == "busy" { sawBusy = true; idleSince = nil }
            else {
                idleSince = idleSince ?? Date()
                if sawBusy || Date().timeIntervalSince(idleSince!) > 8 { break }
            }
            try? await Task.sleep(for: .milliseconds(500))
        }
        guard let entry = named(name, in: live()) else { return "\(name) isn't running any more." }
        return entry.status == "busy"
            ? "\(name) is still working. Wait again, or tell the user it's on it and finish."
            : "\(name) is idle. If it replied, its message is above; if nothing came, it didn't reply."
    }
}

/// Every message the computer agent sends to a session waits for Vesper's four-second cancel,
/// like any send. The agent's tool call is held by `Vesper --guard` until the app writes a verdict
/// for it here: "allow" when the four seconds pass, "deny" when the user cancels. No verdict in
/// time is a no.
enum PeerSend {
    static var directory: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Vesper/peer", isDirectory: true)
    }

    enum Verdict: String, Sendable {
        case allow
        /// The user cancelled it.
        case deny
        /// No live session has that name: nothing to show the user, nothing sent.
        case unknown
        /// Another message was counting down on screen.
        case busy
    }

    static func key(to: String, message: String) -> String {
        let digest = SHA256.hash(data: Data((to + "\u{0}" + message).utf8))
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    static func write(_ verdict: Verdict, key: String, in directory: URL = directory) {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        try? Data(verdict.rawValue.utf8).write(to: directory.appendingPathComponent(key), options: .atomic)
    }

    /// The guard's side. The verdict is used once; anything unreadable is a no.
    static func await(key: String, timeout: Double, in directory: URL = directory) -> Verdict? {
        let file = directory.appendingPathComponent(key)
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if let data = try? Data(contentsOf: file) {
                try? FileManager.default.removeItem(at: file)
                return Verdict(rawValue: String(decoding: data, as: UTF8.self)) ?? .deny
            }
            usleep(100_000)
        } while Date() < end
        return nil
    }

    /// Verdicts nobody collected (the agent stopped first) are cleared when Vesper starts.
    static func clear(in directory: URL = directory) {
        for file in (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? [] {
            try? FileManager.default.removeItem(at: file)
        }
    }
}
