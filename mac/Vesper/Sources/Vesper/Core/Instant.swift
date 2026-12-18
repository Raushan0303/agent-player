import Foundation

/// The hybrid's fast half: what can happen on screen from the words alone, with no
/// model call. "bhai doubt platform ka dikha kya ho raha hai" opens doubt-platform's
/// card while Claude is still writing the spoken answer; "doubt wala khol" skips
/// Claude entirely. Instructions and judgment calls never act here.
enum Instant: Equatable, Sendable {
    case task(String)      // a project's single-task card
    case go(String)        // "le chal": the project's newest session on Vesper Core (the dashboard)
    case open(String)      // "X ki window", "Devin khol": the window the session runs in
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
        case .task(let name), .go(let name), .open(let name): name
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
    /// "Agent player ki window khol": the session's own window, not its card.
    private static let windowWords = ["window", "windows", "editor", "devin", "vs code", "vscode", "cursor", "windsurf",
                                      "विंडो", "डेविन", "एडिटर"]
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
    private static let negations: Set<String> = ["mat", "mt", "nahi", "nahin", "nai", "not", "dont", "don", "never",
                                                 "मत", "नहीं", "नही"]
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

    /// Asking politely or calling her: "ek kaam karo", "विस्पर", "jaldi se".
    private static let callWords: Set<String> = ["ek", "kaam", "jaldi", "se", "zara", "जल्दी", "से", "एक", "काम", "विस्पर",
                                                 "वेस्पर", "whisper", "vesper", "hey", "hi", "ok", "okay", "acha", "accha",
                                                 "अच्छा", "ठीक", "है", "theek", "thik", "hai", "bhai", "भाई", "please", "प्लीज़"]
    static let openVerbs: Set<String> = ["khol", "kholo", "kholna", "kholdo", "kholiye", "open", "launch", "start", "chalu", "chaalu",
                                         "खोल", "खोलो", "खोलना", "खोलदो", "खोलिए", "ओपन", "स्टार्ट", "चालू"]
    /// Any form of "khol" counts, however Deepgram ends it: kholo, kholkar, kholke, खोलकर, खोलिए…
    static func opens(_ word: String) -> Bool {
        openVerbs.contains(word) || word.hasPrefix("khol") || word.hasPrefix("खोल")
    }
    /// How the Mac's English recognizer writes "kholo" / "khol do": "Chrome colour", "Notes whole do".
    /// Only for its words, never Deepgram's. "col" and "close" are left out: they start "close".
    static let macOpenSounds: Set<String> = ["colo", "coloro", "colour", "color", "collar", "collo", "cola", "kolo", "kola",
                                             "cholo", "holo", "hulu", "khulo", "whole", "hold", "hole", "khola"]

    /// The Mac's words, made readable for `read`: its spellings of "kholo" become "kholo", and a
    /// word that can only be the start of one app becomes that app ("calculate" → "calculator").
    nonisolated static func fromMac(_ text: String, apps: Set<String>) -> String {
        let single = apps.filter { !$0.contains(" ") && $0.allSatisfy(\.isLetter) }
        return text.lowercased().split { !$0.isLetter && !$0.isNumber }.map { word -> String in
            let word = String(word)
            if macOpenSounds.contains(word) { return "kholo" }
            guard word.count >= 6, !single.contains(word) else { return word }
            let stem = word.prefix(7)
            let matches = single.filter { $0.hasPrefix(stem) }
            return matches.count == 1 ? matches.first! : word
        }.joined(separator: " ")
    }
    private static let appFillers: Set<String> = ["kar", "karo", "kardo", "do", "de", "di", "dein", "den", "dijiye", "dena",
                                                  "app", "application", "please", "aur", "and",
                                                  "करो", "कर", "दो", "दे", "दें", "दी", "दीजिए", "दीजिये", "देना", "ऐप"]

    /// An installed app named next to an open verb: "settings khol", "open chrome", "कैलकुलेटर खोलो".
    static func app(in words: [String], apps: Set<String>) -> (name: String, words: Range<Int>)? {
        var sounds: [String: String]?
        for length in stride(from: min(3, words.count), through: 1, by: -1) {
            for start in 0...(words.count - length) {
                let phrase = words[start..<(start + length)].joined(separator: " ")
                guard let name = apps.contains(phrase) ? phrase : spokenApp(phrase, apps: apps, cache: &sounds) else { continue }
                // "calculator ko jaldi se kholo", "khol do calculator"
                let after = words[(start + length)..<min(words.count, start + length + 5)]
                let before = words[max(0, start - 2)..<start]
                if after.contains(where: opens) || before.contains(where: opens) {
                    return (name, start..<(start + length))
                }
            }
        }
        return nil
    }

    /// Deepgram often writes app names in Hindi script. Those are matched on their
    /// consonants: "कैलकुलेटर" and "calculator" both sound out as k-l-k-l-t-r.
    private static func spokenApp(_ phrase: String, apps: Set<String>, cache: inout [String: String]?) -> String? {
        guard phrase.unicodeScalars.contains(where: { (0x0900...0x097F).contains($0.value) }) else { return nil }
        let key = sound(phrase)
        guard key.count >= 3 else { return nil }
        if cache == nil {
            var table: [String: String] = [:], clashes: Set<String> = []
            for app in apps where app.allSatisfy(\.isASCII) {
                let appKey = sound(app)
                if let other = table[appKey], other != app { clashes.insert(appKey) } else { table[appKey] = app }
            }
            for clash in clashes { table[clash] = nil }
            cache = table
        }
        return cache?[key]
    }

    /// The consonants of a word as they sound, in either script.
    nonisolated static func sound(_ text: String) -> String {
        var latin = text.lowercased()
        if !latin.allSatisfy(\.isASCII) {
            latin = latin.applyingTransform(.toLatin, reverse: false) ?? latin
            latin = latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin
        }
        let letters = Array(latin)
        var key: [Character] = []
        var index = 0
        while index < letters.count {
            let letter = letters[index]
            var sound: [Character]
            switch letter {
            case "p" where index + 1 < letters.count && letters[index + 1] == "h":
                sound = ["f"]
                index += 1
            case "c", "q", "k": sound = ["k"]
            case "x": sound = ["k", "s"]
            case "z", "s": sound = ["s"]
            case "w", "v": sound = ["v"]
            case "m", "n": sound = ["n"]
            case "b", "d", "f", "g", "j", "l", "p", "r", "t": sound = [letter]
            default: sound = [] // vowels, h, y, spaces and marks
            }
            for character in sound where key.last != character { key.append(character) }
            index += 1
        }
        return String(key)
    }

    // MARK: Straight to the computer agent

    /// Words about the agent sessions: those always go to the planner.
    private static let sessionWords = [
        "session", "sessions", "task", "tasks", "agent", "agents", "pending", "approve", "dashboard", "card", "project",
        "claude", "kaam ho", "kya kaam", "kaam kaha", "kaam kahan", "सेशन", "टास्क", "एजेंट", "पेंडिंग", "अप्रूव", "डैशबोर्ड",
        "प्रोजेक्ट", "काम हो", "क्या काम"
    ]
    /// Telling an agent something ("usko bolo ki chrome extension bana de") is the planner's call.
    private static let telling = [
        "ko bolo", "ko bol", "ko kaho", "se bolo", "se kaho", "se pucho", "ko pucho", "bol do", "bol de", "kah do", "keh do",
        "bhej", "bhejo", "send", "reply", "jawab", "को बोलो", "को बोल", "से बोलो", "को कहो", "से पूछो", "को पूछो", "बोल दो",
        "भेज", "भेजो"
    ]
    /// "isko", "ye wala": with a card on screen, these mean the task on it.
    private static let pointing = ["isko", "usko", "unko", "iska", "uska", "iske", "uske", "isme", "usme", "ye wala", "yeh wala",
                                   "this one", "इसको", "उसको", "इसका", "उसका", "इसके", "उसके", "इसमें", "उसमें", "ये वाला"]

    /// About the Claude sessions: a project, an agent, a task or a message to one.
    static func aboutSessions(_ text: String, projects: [String]) -> Bool {
        guard VoiceCommand.mentions(text, projects: projects).isEmpty else { return true }
        let padded = " " + text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ") + " "
        return (sessionWords + telling).contains { padded.contains(" \($0) ") }
    }

    static func pointsAtSomething(_ text: String) -> Bool {
        let padded = " " + text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ") + " "
        return pointing.contains { padded.contains(" \($0) ") }
    }

    /// While the computer agent works, a follow-up with no project or session in it
    /// is for the agent ("nahi, Devin me", "haan bhej do").
    static func steersComputer(_ text: String, projects: [String]) -> Bool {
        let words = text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        guard !words.isEmpty, VoiceCommand.mentions(text, projects: projects).isEmpty else { return false }
        let padded = " " + words.joined(separator: " ") + " "
        let toAgent = telling.filter { $0.hasPrefix("ko ") || $0.hasPrefix("se ") || $0.hasPrefix("को ") || $0.hasPrefix("से ") }
        return !(sessionWords + toAgent).contains { padded.contains(" \($0) ") }
    }

    static func read(_ text: String, projects: [String], apps: Set<String> = []) -> Reading? {
        let words = text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        guard !words.isEmpty, words.count <= 40 else { return nil }
        let padded = " " + words.joined(separator: " ") + " "
        func has(_ phrases: [String]) -> Bool { phrases.contains { padded.contains(" \($0) ") } }

        // Opening an app is harmless, so it happens at once even inside a longer
        // instruction ("calculator khol aur 12 times 34 kar"); the agent does the rest.
        // "calculator mat kholo" / "don't open notes": never open what they said not to.
        if VoiceCommand.mentions(text, projects: projects).isEmpty, !words.contains(where: negations.contains),
           let found = app(in: words, apps: apps) {
            let rest = words.indices.filter { !found.words.contains($0) }.map { words[$0] }
                .filter { !fillers.contains($0) && !opens($0) && !appFillers.contains($0) && !callWords.contains($0) }
            return Reading(action: .app(found.name), pure: rest.isEmpty)
        }
        guard words.count <= 24 else { return nil }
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
            if has(windowWords) { return Reading(action: .open(project), pure: pure) }
            if has(goThere) { return Reading(action: .go(project), pure: pure) }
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
        case .task(let project): "Theek hai, \(spoken(project)) khol raha hoon."
        case .go(let project): "Theek hai, \(spoken(project)) dikha raha hoon."
        case .open(let project): "Theek hai, \(spoken(project)) ki window la raha hoon."
        case .pending: "Ye rahe pending kaam."
        case .dashboard: "Dashboard khol raha hoon."
        case .app(let name): "Theek hai, \(name.capitalized) khol raha hoon."
        }
    }

    /// The line Claude reads so it doesn't open the same thing again.
    func done(_ sessionID: String?) -> String {
        switch self {
        case .task(let project): "opened \(project)'s task card (session \(sessionID ?? "?"))"
        case .go(let project): "opened \(project)'s work on the dashboard (session \(sessionID ?? "?"))"
        case .open(let project): "brought \(project)'s window to the front (session \(sessionID ?? "?"))"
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
        // Deepgram sends interims about once a second, so a second agreeing read rarely comes
        // before the final words. An app named beside an open verb is harmless to open at once.
        let needed = if case .app = action { 1 } else { 2 }
        guard seen >= needed else { return nil }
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
