import Foundation

/// Puts a key the user pasted on the card into the project's env file. The value goes from the
/// card to that file and nowhere else: never to a model, a log, the history or an agent. The
/// agent is told only the variable's name and the file.
enum EnvFile {
    enum Problem: Error, Equatable {
        case badName, badValue, notAKey, badFile, noProject, tracked, write

        var explanation: String {
            switch self {
            case .badName: "That variable name isn’t valid."
            case .badValue: "That key is empty or spans several lines."
            case .notAKey: "The clipboard doesn’t look like a key. Copy it, then try again."
            case .badFile: "I only write keys to a .env file inside the project."
            case .noProject: "I can’t find this project’s folder."
            case .tracked: "That file is committed to git, so I won’t put a key in it."
            case .write: "Couldn’t write the file."
            }
        }
    }

    struct Saved: Equatable, Sendable {
        let name: String
        let file: String
        /// The file wasn't git-ignored, so Vesper added it to .gitignore.
        let ignoredNow: Bool
    }

    nonisolated static func validName(_ name: String) -> Bool {
        name.wholeMatch(of: /[A-Z][A-Z0-9_]{1,63}/) != nil
    }

    /// A relative path to an env file inside the project: ".env", ".env.local", "server/.env".
    /// Example and template files are committed, so they're never a place for a key.
    nonisolated static func allowedFile(_ path: String) -> String? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "`'\""))
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard !trimmed.hasPrefix("/"), !trimmed.hasPrefix("~"), let last = parts.last, parts.count <= 4,
              !parts.contains(where: { $0 == ".." || $0 == "." || $0.contains("\\") }) else { return nil }
        let name = last.lowercased()
        guard name == ".env" || name.hasPrefix(".env.") || name.hasSuffix(".env") else { return nil }
        for word in ["example", "sample", "template", "dist", "defaults"] where name.contains(word) { return nil }
        return parts.joined(separator: "/")
    }

    /// The value, cleaned of the spaces and line ends a copy adds. A clipboard paste must look
    /// like a key (one word, at least 8 characters): a copied sentence is refused.
    nonisolated static func clean(_ value: String, fromClipboard: Bool) throws -> String {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.count <= 4096,
              !value.contains(where: { $0.isNewline || $0 == "\0" }) else { throw Problem.badValue }
        if fromClipboard, value.count < 8 || value.contains(where: \.isWhitespace) { throw Problem.notAKey }
        return value
    }

    /// NAME=value, quoted only when the value needs it.
    nonisolated static func line(_ name: String, _ value: String) -> String {
        if value.wholeMatch(of: /[A-Za-z0-9_.\/+=:@,-]+/) != nil { return "\(name)=\(value)" }
        let escaped = value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        return "\(name)=\"\(escaped)\""
    }

    /// The file's text with NAME set: an existing NAME= (or export NAME=) line is replaced in place.
    nonisolated static func updated(_ text: String, name: String, value: String) -> String {
        var lines = text.isEmpty ? [] : text.components(separatedBy: "\n")
        if lines.last == "" { lines.removeLast() }
        let entry = line(name, value)
        let pattern = try! Regex("^\\s*(export\\s+)?\(name)\\s*=")
        if let index = lines.firstIndex(where: { $0.firstMatch(of: pattern) != nil }) {
            lines[index] = entry
            lines.removeAll { $0 != entry && $0.firstMatch(of: pattern) != nil }
        } else {
            lines.append(entry)
        }
        return lines.joined(separator: "\n") + "\n"
    }

    nonisolated static func save(name: String, value: String, file: String, in project: String) throws -> Saved {
        guard validName(name) else { throw Problem.badName }
        guard let relative = allowedFile(file) else { throw Problem.badFile }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: project, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw Problem.noProject
        }
        let root = URL(fileURLWithPath: project).standardizedFileURL.resolvingSymlinksInPath()
        let target = root.appendingPathComponent(relative).standardizedFileURL
        let folder = target.deletingLastPathComponent().resolvingSymlinksInPath().path
        guard folder == root.path || folder.hasPrefix(root.path + "/"),
              FileManager.default.fileExists(atPath: folder),
              // A linked .env points somewhere outside on purpose; replacing the link would break that.
              (try? FileManager.default.destinationOfSymbolicLink(atPath: target.path)) == nil else { throw Problem.badFile }
        let repo = git(["rev-parse", "--is-inside-work-tree"], in: root.path) == 0
        if repo, git(["ls-files", "--error-unmatch", "--", relative], in: root.path) == 0 { throw Problem.tracked }
        let old = (try? String(contentsOf: target, encoding: .utf8)) ?? ""
        do {
            try Data(updated(old, name: name, value: value).utf8).write(to: target, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        } catch { throw Problem.write }
        var ignoredNow = false
        if repo, git(["check-ignore", "-q", "--", relative], in: root.path) == 1 {
            let ignore = root.appendingPathComponent(".gitignore")
            var text = (try? String(contentsOf: ignore, encoding: .utf8)) ?? ""
            if !text.isEmpty, !text.hasSuffix("\n") { text += "\n" }
            text += relative + "\n"
            ignoredNow = (try? Data(text.utf8).write(to: ignore, options: .atomic)) != nil
        }
        return Saved(name: name, file: relative, ignoredNow: ignoredNow)
    }

    /// What the agent is told. Never the value.
    nonisolated static func message(_ saved: Saved) -> String {
        let place = saved.file.contains("/") ? "\(saved.file) (relative to the project folder)" : "\(saved.file) in the project folder"
        var text = "I've saved \(saved.name) in \(place). Read it from there and carry on with what you were doing."
        if saved.ignoredNow { text += " I also added \(saved.file) to .gitignore so it can't be committed." }
        return text + " Never print, log or commit its value."
    }

    /// The exit status of a short git command, or -1 if git couldn't run.
    private nonisolated static func git(_ arguments: [String], in folder: String) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        process.arguments = ["-C", folder] + arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return -1 }
        process.waitUntilExit()
        return process.terminationStatus
    }
}
