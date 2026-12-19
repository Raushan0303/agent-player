import Foundation

/// The conversation, kept on this Mac so a restart doesn't lose the thread. Only the
/// last hour is loaded back; older lines are dropped on the next save.
struct HistoryStore {
    struct Line: Codable, Equatable {
        let role: String
        let text: String
        let at: Double // seconds since 1970
        /// For the user's lines: the window they were looking at ("Google Chrome — “Play Console”"),
        /// so "wahi wala" and "wahan" still mean something a few turns later.
        var seen: String? = nil
    }

    static let keep: TimeInterval = 60 * 60
    static let limit = 16

    let url: URL

    static var standard: HistoryStore {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return HistoryStore(url: base.appendingPathComponent("Vesper/history.json"))
    }

    /// Lines from the last hour, oldest first.
    func load(now: Date = Date()) -> [Line] {
        guard let data = try? Data(contentsOf: url),
              let lines = try? JSONDecoder().decode([Line].self, from: data) else { return [] }
        return Self.recent(lines, now: now)
    }

    func save(_ lines: [Line], now: Date = Date()) {
        let kept = Self.recent(lines, now: now)
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(kept).write(to: url, options: [.atomic])
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        } catch {
            Log.note("history not saved: \(error.localizedDescription)")
        }
    }

    static func recent(_ lines: [Line], now: Date) -> [Line] {
        let cutoff = now.timeIntervalSince1970 - keep
        return Array(lines.filter { $0.at >= cutoff }.suffix(limit))
    }

    /// Long lines are clipped and anything that looks like a secret is never written.
    static func clean(_ text: String) -> String {
        let clipped = String(text.prefix(600))
        let words = clipped.split(separator: " ", omittingEmptySubsequences: false).map { word -> String in
            let w = String(word)
            if w.hasPrefix("sk-") || w.hasPrefix("xi-") || w.contains("api_key=") || w.contains("token=") { return "[redacted]" }
            return w
        }
        return words.joined(separator: " ")
    }
}
