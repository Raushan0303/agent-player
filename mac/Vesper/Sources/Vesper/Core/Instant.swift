import Foundation

/// The hybrid's fast half: what can happen on screen from the words alone, with no
/// model call. "bhai doubt platform ka dikha kya ho raha hai" opens doubt-platform's
/// card while Claude is still writing the spoken answer; "doubt wala khol" skips
/// Claude entirely. Instructions and judgment calls never act here.
enum Instant: Equatable, Sendable {
    case task(String)      // a project's single-task card
    case open(String)      // "le chal": the project's page on the dashboard
    case pending
    case dashboard
    case app(String)       // "settings khol": an installed app, opened at once

    struct Reading: Equatable, Sendable {
        let action: Instant
        /// A bare command, nothing to explain: Claude is skipped.
        let pure: Bool
    }

    var project: String? {
        switch self {
        case .task(let name), .open(let name): name
        case .pending, .dashboard, .app: nil
        }
    }

    // Phrases are matched on whole words, padded with spaces.
    private static let look = [
        "dikha", "dikhao", "dikhana", "dikhado", "dikha do", "show", "show me", "khol", "kholo", "khol do", "open",
        "kya ho raha", "kya ho rha", "kya chal raha", "kya scene", "kya hua", "kya haal", "status", "update",
        "batao", "bata", "details",
        "दिखा", "दिखाओ", "दिखाना", "दिखा दो", "खोल", "खोलो", "खोल दो", "क्या हो रहा", "क्या चल रहा", "क्या सीन",
        "क्या हुआ", "क्या हाल", "स्टेटस", "अपडेट", "बताओ", "बता"
    ]
    private static let goThere = ["le chal", "le chalo", "le ja", "take me", "go to", "ले चल", "ले चलो", "ले जा"]
    private static let pendingWords = [
        "pending", "kya bacha", "kya baki", "kya baaki", "kya zaroorat", "kya jarurat", "kya chahiye", "what needs me",
        "kis kis ko", "पेंडिंग", "क्या बचा", "क्या बाकी", "क्या ज़रूरत", "क्या जरूरत", "क्या चाहिए"
    ]
    /// Wanting an explanation: Claude still answers aloud, after the screen moved.
    private static let explain = [
        "kya", "kaisa", "kaise", "kahan tak", "kitna", "kyun", "kyu", "what", "whats", "how", "why", "status",
        "update", "batao", "bata", "scene", "haal", "details", "hua", "raha", "rha",
        "क्या", "कैसा", "कहाँ तक", "कितना", "बताओ", "बता", "सीन", "हाल", "हुआ", "रहा"
    ]
    /// Instructions and judgment calls: only Claude decides those.
    private static let blockers = [
        "se bolo", "bol de", "bol do", "bolo ki", "ask it", "bhej", "bhejo", "send", "approve", "reply", "jawab", "fix", "chala", "chalao",
        "bana", "banao", "likh", "likho", "change", "hata", "hatao", "delete", "merge", "deploy", "aise", "aisa",
        "waise", "kya hoga", "hoga", "karna chahiye", "kya karu", "kya karun", "should",
        "बोल दो", "भेज", "भेजो", "अप्रूव", "ऐसे", "वैसे", "क्या होगा", "होगा"
    ]
    /// "kar", "karo" make an instruction unless they only finish "open karo" / "band karo".
    private static let doing: Set<String> = ["kar", "karo", "kardo", "karde", "karna", "करो", "कर", "करना"]
    private static let harmless: Set<String> = ["open", "khol", "band", "close", "ok", "okay", "on", "off", "ओपन", "खोल", "बंद", "ऑन", "ऑफ"]
    /// "kya kar raha hai" describes; "kar do" commands.
    private static let progressive: Set<String> = ["raha", "rahi", "rahe", "rha", "rhi", "रहा", "रही", "रहे"]
    /// "doubt ko bolo …" tells an agent; "mere ko batao" asks Vesper.
    private static let tellWords: Set<String> = ["bolo", "bol", "batao", "kaho", "keh", "बोलो", "बोल", "बताओ", "कहो"]
    private static let me: Set<String> = ["mere", "mujh", "hum", "humko", "hamko", "मेरे", "मुझ", "हम"]
    private static let them: Set<String> = ["isko", "usko", "unko", "ise", "use", "इसको", "उसको", "उनको"]
    private static let fillers: Set<String> = [
        "bhai", "yaar", "please", "zara", "jara", "mere", "mera", "mujhe", "ko", "ka", "ki", "ke", "wala", "wali",
        "vesper", "whisper", "ab", "abhi", "ek", "baar", "to", "toh", "na", "do", "de", "me", "mein", "the", "it",
        "भाई", "यार", "मेरे", "मुझे", "को", "का", "की", "के", "वाला", "अब", "ज़रा", "ना", "दो", "में"
    ]

    static let openVerbs: Set<String> = ["khol", "kholo", "kholna", "kholdo", "open", "launch", "खोल", "खोलो", "ओपन"]
    private static let appFillers: Set<String> = ["kar", "karo", "kardo", "do", "de", "app", "application", "please", "aur", "and",
                                                  "करो", "कर", "दो", "ऐप"]

    /// An installed app named next to an open verb: "settings khol", "open chrome".
    static func app(in words: [String], apps: Set<String>) -> (name: String, words: Range<Int>)? {
        for length in stride(from: min(3, words.count), through: 1, by: -1) {
            for start in 0...(words.count - length) {
                let name = words[start..<(start + length)].joined(separator: " ")
                guard apps.contains(name) else { continue }
                let after = words[(start + length)..<min(words.count, start + length + 3)]
                if after.contains(where: openVerbs.contains) || (start > 0 && openVerbs.contains(words[start - 1])) {
                    return (name, start..<(start + length))
                }
            }
        }
        return nil
    }

    static func read(_ text: String, projects: [String], apps: Set<String> = []) -> Reading? {
        let words = text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        guard !words.isEmpty, words.count <= 24 else { return nil }
        let padded = " " + words.joined(separator: " ") + " "
        func has(_ phrases: [String]) -> Bool { phrases.contains { padded.contains(" \($0) ") } }

        // Opening an app is harmless, so it happens at once even inside a longer
        // instruction ("calculator khol aur 12 times 34 kar"); the agent does the rest.
        if VoiceCommand.mentions(text, projects: projects).isEmpty, let found = app(in: words, apps: apps) {
            let rest = words.indices.filter { !found.words.contains($0) }.map { words[$0] }
                .filter { !fillers.contains($0) && !openVerbs.contains($0) && !appFillers.contains($0) }
            return Reading(action: .app(found.name), pure: rest.isEmpty)
        }
        if has(blockers) { return nil }
        for (index, word) in words.enumerated() where doing.contains(word) {
            let next = index + 1 < words.count ? words[index + 1] : ""
            if progressive.contains(next) { continue }
            if index == 0 || !harmless.contains(words[index - 1]) { return nil }
        }
        for (index, word) in words.enumerated() where tellWords.contains(word) && index > 0 {
            let before = words[index - 1]
            if them.contains(before) { return nil }
            if before == "ko" || before == "को", index < 2 || !me.contains(words[index - 2]) { return nil }
        }
        let command = VoiceCommand.interpret(text, sessionID: nil, projects: projects)
        switch command {
        case .instruct, .choose, .brain, .dismiss, .back, .speak: return nil
        default: break
        }

        let named = VoiceCommand.mentions(text, projects: projects)
        guard named.count <= 1 else { return nil } // "doubt aur video dono": Claude decides
        let core = words.filter { !fillers.contains($0) }
        let wantsWords = words.contains { explain.contains($0) } || has(explain.filter { $0.contains(" ") })
        let pure = !wantsWords && core.count <= 6

        if let project = named.first?.name {
            if has(goThere) { return Reading(action: .open(project), pure: pure) }
            if has(look) || has(pendingWords) { return Reading(action: .task(project), pure: pure) }
            return nil
        }
        if has(pendingWords) { return Reading(action: .pending, pure: pure) }
        if padded.contains(" dashboard ") || padded.contains(" डैशबोर्ड ") {
            if has(look) || has(goThere) { return Reading(action: .dashboard, pure: pure) }
        }
        return nil
    }

    /// What Vesper says for a bare command, without asking Claude.
    func acknowledgement() -> String {
        func spoken(_ project: String) -> String { project.replacingOccurrences(of: "-", with: " ") }
        return switch self {
        case .task(let project): "ठीक है, \(spoken(project)) खोल रही हूँ।"
        case .open(let project): "ठीक है, \(spoken(project)) पे ले चल रही हूँ।"
        case .pending: "ये रहे pending काम।"
        case .dashboard: "Dashboard खोल रही हूँ।"
        case .app(let name): "ठीक है, \(name.capitalized) खोल रही हूँ।"
        }
    }

    /// The line Claude reads so it doesn't open the same thing again.
    func done(_ sessionID: String?) -> String {
        switch self {
        case .task(let project): "opened \(project)'s task card (session \(sessionID ?? "?"))"
        case .open(let project): "took them to \(project)'s page on the dashboard (session \(sessionID ?? "?"))"
        case .pending: "opened the pending list"
        case .dashboard: "opened the dashboard"
        case .app(let name): "opened the \(name) app and brought it to the front"
        }
    }
}

/// While they are still talking: an instant action fires once the same reading has
/// come back from two interim updates in a row, so a half-heard word can't move the
/// screen. The final words can still correct it.
struct InstantGate {
    private var candidate: Instant?
    private var seen = 0
    private(set) var fired: Instant?

    mutating func interim(_ reading: Instant.Reading?) -> Instant? {
        guard fired == nil else { return nil }
        guard let action = reading?.action else { candidate = nil; seen = 0; return nil }
        if action == candidate { seen += 1 } else { candidate = action; seen = 1 }
        guard seen >= 2 else { return nil }
        fired = action
        return action
    }

    /// The final reading: fires if nothing fired yet, or if it differs from what did.
    mutating func final(_ reading: Instant.Reading?) -> Instant? {
        guard let action = reading?.action, action != fired else { return nil }
        fired = action
        return action
    }

    mutating func reset() { self = InstantGate() }
}
