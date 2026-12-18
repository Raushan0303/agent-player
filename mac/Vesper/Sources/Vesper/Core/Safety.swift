import Foundation

enum Safety {
    static let refusal = "WhatsApp aur Telegram main nahi kholta, wo aapko khud karna hoga."
    static let blockedBundles = ["net.whatsapp.WhatsApp", "desktop.WhatsApp", "ru.keepcoder.Telegram",
                                 "org.telegram.desktop", "com.tdesktop.Telegram"]

    static func blocked(bundleID: String) -> Bool {
        blockedBundles.contains { $0.caseInsensitiveCompare(bundleID) == .orderedSame }
    }


    private static let blockedHosts = ["whatsapp.com", "whatsapp.net", "wa.me", "telegram.org", "telegram.me", "t.me", "telegram.dog", "wa.link"]

    /// WhatsApp's and Telegram's own sites, web.whatsapp.com and web.telegram.org included.
    static func blocked(host: String) -> Bool {
        let host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return blockedHosts.contains { host == $0 || host.hasSuffix("." + $0) }
    }

    /// Links Vesper may open in the browser: web pages only, never WhatsApp or Telegram.
    static func allows(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".")),
              !host.isEmpty, !host.contains("%"), url.user == nil, url.password == nil else { return false }
        return !blocked(host: host)
    }

    private static let controls: Set<Substring> = [
        "open", "launch", "read", "send", "message", "reply", "check", "browse", "view", "navigate",
        "post", "access", "control", "scrape", "fetch", "forward", "download", "use", "show",
        "khol", "kholo", "bhej", "bhejo", "padh", "padho", "chala", "dikhao", "dikha", "देखो", "दिखाओ", "दिखा",
        "जवाब", "खोल", "खोलो", "भेज", "भेजो", "पढ़", "पढ़ो"
    ]
    private static let appNames: Set<String> = [
        "whatsapp", "whatsap", "watsapp", "whatsupapp", "telegram", "telegrm",
        "व्हाट्सएप", "व्हाट्सऐप", "वॉट्सऐप", "टेलीग्राम"
    ]
    private static let projectNouns: Set<Substring> = ["project", "integration", "repo", "repository", "codebase"]

    static func requestsAppControl(_ question: String) -> Bool {
        let folded = question.folding(options: [.caseInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US"))
        let words = folded.split { !$0.isLetter && !$0.isNumber }
        guard words.contains(where: controls.contains) else { return false }
        if blockedHosts.contains(where: { folded.contains($0 + "/") || folded.hasSuffix($0) }) { return true }
        // Speech recognition can split names into “Whats App” or “Tele-gram”.
        for i in words.indices {
            var candidate = ""
            for j in words[i...].indices.prefix(3) {
                candidate += words[j]
                guard appNames.contains(candidate) else { continue }
                // “Check the WhatsApp Business integration” targets the project.
                // A later, unrelated mention of a project must not exempt an app.
                let following = words[(j + 1)...].drop { ["business", "api", "setup"].contains($0) }
                if let noun = following.first, projectNouns.contains(noun) { break }
                return true
            }
        }
        return false
    }

    /// A tool call too costly to allow by voice alone: deleting, rewriting history, deploying, root.
    /// The user clicks those themselves.
    static func risky(_ permission: String) -> Bool {
        let text = " " + permission.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ") + " "
        let marks = [" rm ", " rmdir ", " unlink ", " shred ", " sudo ", " git push -f", " git push --force", " reset --hard",
                     " clean -f", " branch -d ", " filter-branch", " drop table", " drop database", " truncate ",
                     " delete from ", " mkfs", " dd if=", " chmod -r", " chown -r", " deploy", " --prod",
                     " kubectl delete", " terraform apply", " terraform destroy"]
        return marks.contains { text.contains($0) }
    }
}
