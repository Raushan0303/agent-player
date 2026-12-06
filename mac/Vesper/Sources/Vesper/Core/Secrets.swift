import Foundation

/// API keys come from the project's `.env` (agent-player/.env, owner-only, git-ignored).
/// Found by walking up from the app bundle, so no Keychain prompts after rebuilds.
/// Values are only held in memory: never logged or written anywhere else.
enum Secrets {
    static let file: URL? = {
        if let path = ProcessInfo.processInfo.environment["VESPER_ENV_FILE"] {
            return URL(fileURLWithPath: path)
        }
        var folder = Bundle.main.bundleURL.deletingLastPathComponent()
        for _ in 0..<6 {
            let candidate = folder.appendingPathComponent(".env")
            if FileManager.default.isReadableFile(atPath: candidate.path) { return candidate }
            folder.deleteLastPathComponent()
        }
        return nil
    }()

    static func parse(_ text: String) -> [String: String] {
        var values: [String: String] = [:]
        for line in text.split(whereSeparator: \.isNewline) {
            let entry = line.trimmingCharacters(in: .whitespaces)
            guard !entry.hasPrefix("#"), let equals = entry.firstIndex(of: "=") else { continue }
            let name = entry[..<equals].trimmingCharacters(in: .whitespaces)
                .replacingOccurrences(of: "export ", with: "")
            var value = entry[entry.index(after: equals)...].trimmingCharacters(in: .whitespaces)
            if value.count >= 2, let first = value.first, let last = value.last,
               first == last, first == "\"" || first == "'" { value = String(value.dropFirst().dropLast()) }
            if !name.isEmpty, !value.isEmpty { values[name] = value }
        }
        return values
    }

    static func settings() -> [String: String] {
        guard let file, let text = try? String(contentsOf: file, encoding: .utf8) else { return [:] }
        return parse(text)
    }

    @concurrent
    static func value(_ name: String) async -> String? {
        settings()[name]
    }
}

struct VoiceCredentials: Sendable {
    let elevenLabs = Task { await Secrets.value("ELEVENLABS_API_KEY") }
    let deepgram = Task { await Secrets.value("DEEPGRAM_API_KEY") }
}
