import Foundation

enum VoiceCommand: Equatable {
    case brain(Brain.Choice)
    case dismiss, back, show(String), expand, speak, pending, choose(Choice)
    case project(String), instruct(project: String?, text: String), question

    private static let fillers: Set<String> = ["please", "okay", "ok", "bhai", "yaar", "vesper", "whisper"]
    private static let tail: Set<String> = ["karo", "kar", "do", "de", "dena", "bhej", "bhejo", "it", "wala", "option",
                                            "करो", "कर", "दो", "भेज", "वाला"]
    private static let affirm: Set<String> = [
        "ok karo", "okay karo", "ok kar do", "okay kar do", "ok kardo", "approve", "approve karo", "approve kar do",
        "approve it", "kar do", "haan kar do", "haan karo", "go ahead", "send it", "bhej do", "haan bhej do",
        "yes do it", "do it", "accept", "accept karo", "ओके करो", "ओके कर दो", "कर दो", "हाँ कर दो", "भेज दो",
        "हाँ भेज दो", "अप्रूव करो", "अप्रूव कर दो"
    ]
    private static let ordinals: [String: Int] = [
        "pehla": 0, "pahla": 0, "first": 0, "1": 0, "one": 0, "पहला": 0, "पहले": 0,
        "doosra": 1, "dusra": 1, "second": 1, "2": 1, "two": 1, "दूसरा": 1,
        "teesra": 2, "tisra": 2, "third": 2, "3": 2, "three": 2, "तीसरा": 2
    ]
    private static let pendingWords: Set<String> = ["pending", "baaki", "baki", "bacha", "bache", "left", "बाकी", "बचा", "पेंडिंग"]
    private static let needWords: Set<String> = ["need", "needs", "chahiye", "zaroori", "zaruri", "status", "haal", "update",
                                                 "kya", "what", "whats", "चाहिए", "ज़रूरी", "क्या", "स्टेटस",
                                                 "pending", "baaki", "baki", "bacha", "bache", "left", "बाकी", "बचा", "पेंडिंग"]
    private static let questionWords: Set<String> = ["kya", "kaise", "kitna", "kitne", "kab", "kyun", "kaun", "what", "how",
                                                     "why", "when", "which", "who", "क्या", "कैसे", "कितना", "कब", "क्यों", "कौन"]
    private static let tell: Set<String> = ["bolo", "bol", "kaho", "batao", "बोलो", "बोल", "कहो"]

    /// Match whole tokens, including joined or spaced names and an unambiguous first
    /// component ("doubt wala" → "doubt-platform"). Prefer the longest match at each position.
    static func mentions(_ text: String, projects: [String]) -> [(name: String, at: Int)] {
        func tokens(_ name: String) -> [String] {
            name.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        }
        let words = tokens(text)
        let names = projects.map { ($0, tokens($0)) }.filter { !$0.1.isEmpty }
        let prefixes = Dictionary(grouping: names, by: { $0.1[0] })
        var found: [(name: String, at: Int)] = []
        var i = 0
        while i < words.count {
            var best: (name: String, length: Int)?
            for (name, parts) in names {
                let length = words[i...].starts(with: parts) ? parts.count : words[i] == parts.joined() ? 1 : 0
                if length > (best?.length ?? 0) { best = (name, length) }
            }
            if best == nil, words[i].count >= 4, let matches = prefixes[words[i]], matches.count == 1 {
                best = (matches[0].0, 1)
            }
            if let best, !found.contains(where: { $0.name == best.name }) { found.append((best.name, i)) }
            i += best?.length ?? 1
        }
        return found
    }

    static func mentioned(_ text: String, projects: [String]) -> (name: String, at: Int)? {
        mentions(text, projects: projects).first
    }

    static func brainChoice(_ text: String) -> Brain.Choice? {
        let phrase = core(text).replacingOccurrences(of: "a p i", with: "api")
            .replacingOccurrences(of: "एपीआई", with: "api").replacingOccurrences(of: "मैक्स", with: "max")
            .replacingOccurrences(of: "सब्सक्रिप्शन", with: "subscription")
            .replacingOccurrences(of: "पे", with: "pe").replacingOccurrences(of: "चल", with: "chal")
        for name in ["api", "max", "subscription"] {
            if ["switch to \(name)", "\(name) pe chal", "\(name) par chal"].contains(phrase) {
                return name == "api" ? .api : .max
            }
        }
        return nil
    }

    /// `options` are the open card's choices, so "go" or "hold" can pick one.
    static func interpret(_ text: String, sessionID: String?, options: [String] = [], projects: [String] = []) -> Self {
        let words = text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init)
        if let choice = brainChoice(text) { return .brain(choice) }
        let full = words.joined(separator: " ")
        let phrase = words.filter { !fillers.contains($0) }.joined(separator: " ")
        switch phrase {
        case "skip", "skip it", "later", "stop", "not now", "baad mein", "बाद में", "cancel", "ruko", "रुको",
             "band karo", "बंद करो", "nahi", "नहीं", "thanks", "thank you", "shukriya", "got it":
            return .dismiss
        case "take me back", "go back", "bring me back", "wapas le chalo", "वापस ले चलो":
            return .back
        case "take me there", "le chalo", "open karo", "kholo", "खोलो", "wahan le chalo", "ले चलो", "वहाँ ले चलो",
             "task pe le chalo", "task pe le ja", "task par le chalo", "go to the task", "open the task", "chalo":
            if let sessionID { return .show(sessionID) }
        case "kya hai", "kya hai ye", "ye kya hai", "khol ke dikha", "khol ke dikhao", "dikha", "dikhao", "dikha do",
             "batao", "show me", "show it", "what is it", "details", "क्या है", "खोल के दिखा", "खोल के दिखाओ",
             "दिखाओ", "दिखा दो", "बताओ":
            return .expand
        default: break
        }
        if asksToSpeak(text), words.count <= 5, !words.contains(where: { $0.hasSuffix("ko") || $0 == "को" }) {
            return .speak
        }
        if affirm.contains(full) || affirm.contains(phrase) { return .choose(.affirm) }
        var core = phrase.split(separator: " ").map(String.init)
        while let last = core.last, tail.contains(last), core.count > 1 { core.removeLast() }
        let picked = core.joined(separator: " ")
        if !options.isEmpty, options.contains(where: { NeedCard.lead($0) == picked }) { return .choose(.word(picked)) }
        let numbered = core.filter { !["option", "number", "wala", "वाला"].contains($0) }
        if numbered.count == 1, let index = ordinals[numbered[0]] { return .choose(.ordinal(index)) }

        let target = mentioned(text, projects: projects)
        // "video-studio ko bolo …", "usko bolo …", "tell video-studio to …". "mere ko batao",
        // "mujhko batao" ask Vesper herself.
        let me: Set<String> = ["mere", "mera", "mujh", "mujhe", "hum", "ham", "humko", "hamko", "mujhko", "मेरे", "मुझ", "हम", "मुझको", "हमको"]
        if let say = words.indices.first(where: { index in
            tell.contains(words[index]) && index > 0 && !me.contains(words[index - 1])
                && !(index > 1 && ["ko", "को"].contains(words[index - 1]) && me.contains(words[index - 2]))
                && (words[index - 1].hasSuffix("ko") || words[index - 1] == "को"
                || ["usko", "isko", "unko", "ise", "use", "se"].contains(words[index - 1]))
        }) {
            let rest = words[(say + 1)...].drop { ["do", "ki", "ke", "that", "दो", "कि"].contains($0) }
            if rest.count >= 2 { return .instruct(project: target?.name, text: rest.joined(separator: " ")) }
        }
        if let first = words.firstIndex(of: "tell"), let to = words[first...].firstIndex(of: "to"), to + 2 < words.count {
            return .instruct(project: target?.name, text: words[(to + 1)...].joined(separator: " "))
        }
        // "video-studio mein context aise manage kar, video bana": an instruction, not a question.
        if let target, let mein = words.indices.first(where: { $0 > target.at && ["mein", "me", "में"].contains(words[$0]) }) {
            let rest = Array(words[(mein + 1)...])
            if rest.count >= 3, !rest.contains(where: { questionWords.contains($0) || pendingWords.contains($0) || needWords.contains($0) }),
               !text.contains("?") {
                return .instruct(project: target.name, text: rest.joined(separator: " "))
            }
        }
        if words.contains(where: pendingWords.contains) {
            return target.map { .project($0.name) } ?? .pending
        }
        if let target, words.count <= 8, words.count <= 2 || words.contains(where: needWords.contains)
            || words.contains(where: { ["dikha", "dikhao", "दिखा", "दिखाओ", "show"].contains($0) }) {
            return .project(target.name)
        }
        return .question
    }

    static func needsExplanation(_ text: String, command: Self) -> Bool {
        switch command {
        case .project, .expand, .pending, .speak:
            let tokens = text.lowercased().split { !$0.isLetter }.map(String.init)
            return text.contains("?") || tokens.contains(where: questionWords.contains) ||
                tokens.contains(where: { ["gaya", "गया", "browser", "result", "preview", "link"].contains($0) }) ||
                tokens.contains(where: { ["scene", "status", "update", "haal", "हुआ", "अटका"].contains($0) })
        default: return false
        }
    }

    // MARK: Ending a conversation

    private static let sleep: Set<String> = [
        "so ja", "so jao", "soja", "sojao", "so jaa", "sleep", "go to sleep", "sleep now", "bye", "bye bye", "ok bye",
        "okay bye", "chalo bye", "good night", "goodnight", "stop listening", "band ho ja", "band ho jao",
        "chup ho ja", "chup ho jao", "thats all", "that is all", "bas itna hi", "itna hi", "abhi ke liye bas",
        "सो जा", "सो जाओ", "सोजा", "बाय", "बाय बाय", "गुड नाइट", "बंद हो जा", "बंद हो जाओ", "चुप हो जा",
        "चुप हो जाओ", "बस इतना ही", "इतना ही"
    ]
    private static let halt: Set<String> = [
        "stop", "ruko", "ruk", "ruk jao", "ruk ja", "bas", "bas karo", "band karo", "cancel", "wait", "hold on",
        "रुको", "रुक", "रुक जाओ", "बस", "बस करो", "बंद करो", "स्टॉप"
    ]
    private static let softFillers: Set<String> = fillers.union([
        "ab", "abhi", "now", "tum", "tu", "hey", "hi", "please", "vesper", "whisper", "visper",
        "अब", "भाई", "तुम", "तू", "यार", "विस्पर", "वेस्पर", "प्लीज़", "ओके"
    ])

    private static func core(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "'", with: "").replacingOccurrences(of: "’", with: "")
            .split { !$0.isLetter && !$0.isNumber }.map(String.init)
            .filter { !softFillers.contains($0) }.joined(separator: " ")
    }

    /// "ab so ja Vesper", "bye", "stop listening": the conversation ends and the mic
    /// goes back to listening for the name only.
    static func isSleep(_ text: String) -> Bool {
        sleep.contains(core(text))
    }

    /// "stop", "ruko", "bas": stops what Vesper is doing; with nothing going on, it
    /// ends the conversation.
    static func isHalt(_ text: String) -> Bool {
        halt.contains(core(text))
    }

    /// An explicit read-aloud request also works when automatic speech is off.
    static func asksToSpeak(_ text: String) -> Bool {
        let phrase = " " + text.lowercased().split { !$0.isLetter }.joined(separator: " ") + " "
        return [" bol ke ", " bolke ", " bol kar ", " bolkar ", " bolo ", " sunao ", " suna do ",
                " read it ", " read out ", " out loud ", " aloud ", " speak ", " say it ",
                " बोल के ", " बोलके ", " बोलकर ", " बोलो ", " सुनाओ "].contains { phrase.contains($0) }
    }

    /// Room noise comes back from multilingual STT as short runs of Arabic, Cyrillic
    /// or other scripts. Real turns here are English or Hindi (Latin or Devanagari).
    /// For the log when a turn is dropped: how many letters of each script, never the words.
    static func scriptMix(_ text: String) -> String {
        var latin = 0, devanagari = 0, arabic = 0, other = 0, blocks: Set<UInt32> = []
        for scalar in text.unicodeScalars where CharacterSet.letters.contains(scalar) {
            switch scalar.value {
            case 0...0x024F: latin += 1
            case 0x0900...0x097F: devanagari += 1
            case 0x0600...0x06FF, 0x0750...0x077F, 0xFB50...0xFEFF: arabic += 1
            default: other += 1; blocks.insert(scalar.value & ~0x7F)
            }
        }
        let named = blocks.sorted().map { String(format: "U+%04X", $0) }.joined(separator: " ")
        return "latin \(latin), devanagari \(devanagari), arabic \(arabic), other \(other)"
            + (named.isEmpty ? "" : " in \(named)")
    }

    static func readable(_ text: String) -> Bool {
        let letters = text.unicodeScalars.filter { CharacterSet.letters.contains($0) }
        guard !letters.isEmpty else { return false }
        let known = letters.filter { $0.isASCII || (0x0900...0x097F).contains($0.value) }
        return Double(known.count) >= Double(letters.count) * 0.7
    }
}

enum DashboardRoute {
    static func session(_ id: String) -> URL? {
        guard !id.isEmpty, id.utf8.count <= 256, id.allSatisfy({
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_")
        }) else { return nil }
        return URL(string: "http://127.0.0.1:7777/#/s/" + id)
    }

    /// "#/p/<project>", the project's wheel on the dashboard.
    static func project(_ name: String) -> String? {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.utf8.count <= 200,
              let encoded = name.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~"))
        else { return nil }
        return "#/p/" + encoded
    }

    static func allows(_ url: URL) -> Bool {
        Safety.allows(url) && url.scheme == "http" && url.host == "127.0.0.1" && url.port == 7777 &&
            url.user == nil && url.password == nil
    }

    enum ReturnTarget { case backend, previous, refused, unavailable }

    static func returnTarget(visited: Bool, bundleID: String?) -> ReturnTarget {
        guard visited else { return .backend }
        guard let bundleID, !bundleID.isEmpty else { return .unavailable }
        return Safety.blocked(bundleID: bundleID) ? .refused : .previous
    }
}

struct Conversation {
    static let followUpSeconds: Double = 4
    private(set) var sessionID: String?
    private(set) var story = ""

    mutating func remember(_ text: String, ids: [String]) {
        sessionID = ids.count == 1 ? ids.first : nil
        story = text
    }

    static func narration(_ text: String) -> String {
        let compact = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard compact.count > 140 else { return compact }
        let prefix = compact.prefix(138)
        if let end = prefix.lastIndex(where: { ".!?".contains($0) }) {
            return String(prefix[...end])
        }
        return String(prefix.prefix(upTo: prefix.lastIndex(of: " ") ?? prefix.endIndex)) + "…"
    }
}
