import Foundation
import os

/// Local diagnostics only (unified log, never sent anywhere).
/// Read with: log show --last 5m --predicate 'subsystem == "in.vesper.mac"'
enum Log {
    private static let logger = Logger(subsystem: "in.vesper.mac", category: "vesper")
    /// Test runs (`--turn`) also copy notes, and Claude's stderr, into a file.
    nonisolated(unsafe) static var file: FileHandle?
    nonisolated(unsafe) private static var start = Date()

    static func note(_ text: String) {
        logger.notice("\(text, privacy: .public)")
        guard let file else { return }
        file.write(Data((String(format: "%7.2fs ", Date().timeIntervalSince(start)) + text + "\n").utf8))
    }

    static func mirror(to path: String) {
        FileManager.default.createFile(atPath: path, contents: nil)
        file = FileHandle(forWritingAtPath: path)
        start = Date()
    }

    /// Where a child Claude process writes errors: nowhere, except in test runs.
    static var childErrors: Any { file ?? FileHandle.nullDevice }
}

/// What Deepgram heard and what Vesper did with it, for testing: on this Mac only, in
/// ~/Library/Logs/Vesper/heard.txt, and only with `defaults write in.vesper.mac debugTranscript
/// -bool YES`. Words never go to the system log.
enum HeardLog {
    nonisolated(unsafe) static var enabled = UserDefaults.standard.bool(forKey: "debugTranscript")
    static let url = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Vesper/heard.txt")
    private static let queue = DispatchQueue(label: "in.vesper.heard")

    static func note(_ line: String) {
        guard enabled else { return }
        let parts = Calendar.current.dateComponents([.hour, .minute, .second, .nanosecond], from: Date())
        let stamp = String(format: "%02d:%02d:%02d.%03d ", parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0,
                           (parts.nanosecond ?? 0) / 1_000_000)
        queue.async {
            let manager = FileManager.default
            try? manager.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            // Kept small: past 2 MB the old file is set aside and a new one begins.
            if let size = (try? manager.attributesOfItem(atPath: url.path))?[.size] as? Int, size > 2_000_000 {
                let old = url.deletingPathExtension().appendingPathExtension("old.txt")
                try? manager.removeItem(at: old)
                try? manager.moveItem(at: url, to: old)
            }
            if !manager.fileExists(atPath: url.path) { manager.createFile(atPath: url.path, contents: nil) }
            guard let file = try? FileHandle(forWritingTo: url) else { return }
            defer { try? file.close() }
            _ = try? file.seekToEnd()
            try? file.write(contentsOf: Data((stamp + line + "\n").utf8))
        }
    }
}
