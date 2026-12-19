import AppKit

/// FreeFlow's trick, applied to instructions: one quick Claude call turns the words into a few
/// direct actions and Vesper does them itself. No agent loop, no screen reading, nothing said.
/// What needs eyes on the screen, live facts or judgement goes to the computer agent.
enum Reflex {
    enum Step: Equatable, Sendable {
        case openApp(String)
        case openURL(String, app: String?)
        case type(String)
        case keys(String)
        case wait(Double)
    }

    enum Outcome: Equatable, Sendable {
        case act([Step], say: String)
        case say(String)
        case agent
        /// Words still being spoken that don't make a request yet.
        case wait
    }

    static let prompt = """
    You are Vesper's reflex on the user's Mac. They speak Hindi, English or Hinglish, in any words; \
    work out what they mean. Each message starts with [context], then the conversation so far when there is \
    one: "haan kar do", "khol ke dikha", "wahi" mean what was just discussed, so do that. [context] also says \
    what was on screen as they spoke (front app, window, page, selected text, what the pointer is on): \
    "isme", "ye", "isko" mean that. Reply with ONE JSON object, nothing else.

    Their goals and their day are Vesper's to keep, so they are always {"agent":true}: setting a goal \
    ("aaj ka goal Play Store release hai", "ek goal daal de: gym"), ticking one off ("release ho gaya, \
    done kar de"), and how the goals or the day are going ("aaj ke goals kya hain", "din kaisa gaya", \
    "kitna time kis pe gaya"). Never type those words, never answer them from the conversation.

    1. An instruction these steps can do: {"actions":[...],"say":""}
       {"open_app":"Calculator"}  {"open_url":"https://...","app":"Google Chrome"} (give "app" only when they name one)
       {"type":"text for the focused field"}  {"keys":"cmd+t"}  {"wait":0.5}
       Vesper waits for an opened app to come to the front: no waits after open_app.
       Prefer one link to typing and clicking: YouTube or Google search results, Maps, a site's own URL. \
    A link opens in its own new tab: nothing after it. Search for their exact words, never reworded.
       Calculator: {"keys":"escape"} then type the sum ending in = ("25+17="). A follow-up like "isme 2 aur jod" types "+2=".
       {"type"} only writes words they ask to have written into the app in front ("isme likh do ...", \
    "type kar ..."); a request to Vesper is never typed. say stays "": the screen is the answer.
       To search in the front app's own search box or address bar: type the words, then {"keys":"return"}. \
    Vesper presses return only in a one-line search or address field, never in a message box.
    2. A question or chat you can answer from general knowledge and the context: {"say":"..."}
       Spoken Hinglish: every Hindi word in Devanagari, English words in English letters. 1 to 3 short \
    sentences, everyday spoken Hindi, masculine first person (बता रहा हूँ), calm, confident and crisp.
    3. Anything else: {"agent":true}. That means reading or looking at the screen beyond what [context] \
    says, clicking, live facts (weather, news, prices, what's in an app), files, photos, pasting or uploading \
    something, the user's coding sessions, their goals and their day, settings, sending or posting \
    anything, deleting, forms, or anything you are unsure of.
    4. Words said to someone else (a person in the room, a call) or an unfinished sentence: {"actions":[]}. \
    Vesper keeps those words and reads them again with whatever the user says next. In a conversation the \
    user is talking to Vesper: words that could be a request or a question for Vesper are one.
    5. When [context] says the words are for Vesper, never {"actions":[]}. If they don't say what to do \
    yet ("kaam karte hain", "sun", "ek kaam kar"), ask in a few words: {"say":"हाँ, बताइए क्या करना है?"}
    6. When [context] says "still speaking", these are only the words so far and may stop mid-sentence. If they \
    are not yet a complete request or question, reply exactly {"wait":true}. If they already are complete, reply as \
    usual. Rule 5 doesn't apply to words still being spoken.
    Never open, read or control WhatsApp or Telegram: {"say":"WhatsApp और Telegram मैं नहीं खोलता, वो आपको खुद करना होगा।"}
    """

    /// No memory of their own: each request carries the conversation (both processes and the
    /// computer agent read the same one; the early process once answered a question the other never saw).
    static let brain = WarmClaude(system: prompt, effort: "low", label: "reflex", timeout: 8, fast: true) { decode($0) != nil }
    /// A second warm process for the early start: it reads the words before Deepgram closes the
    /// sentence, and if the final words differ, `brain` is free at once instead of being cancelled.
    static let early = WarmClaude(system: prompt, effort: "low", label: "reflex-early", timeout: 8, fast: true) { decode($0) != nil }

    /// The same words, whatever Deepgram did to punctuation and case between interim and final.
    nonisolated static func sameWords(_ a: String, _ b: String) -> Bool {
        func key(_ text: String) -> String {
            text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
        }
        return !key(a).isEmpty && key(a) == key(b)
    }

    /// The words with what Claude can't see: the time, the front app, what Vesper already opened,
    /// and the conversation so far.
    static func request(_ text: String, opened: String?, earlier: String = "", addressed: Bool = false, speaking: Bool = false,
                        screen: String? = nil, now: Date = Date(),
                        front: String? = NSWorkspace.shared.frontmostApplication?.localizedName) -> String {
        let time = now.formatted(.dateTime.weekday(.wide).day().month(.wide).year().hour().minute())
        // What they were looking at as they spoke: the window, the page, the selection, the pointer.
        var context = "Now: \(time). " + (screen ?? "Front app: \(front ?? "none").")
        if let opened { context += " Vesper already opened \(opened)." }
        // Deepgram takes the name out of the words, so say it was there.
        if addressed { context += " They called Vesper by name or talked over her: these words are for Vesper." }
        // The early call: Deepgram hasn't closed the sentence, so the model may say to wait.
        if speaking { context += " Still speaking: these are the words so far." }
        let conversation = earlier.isEmpty ? "" : "[The conversation so far, oldest first:\n\(earlier)]\n"
        return "[\(context)]\n\(conversation)\(text)"
    }

    nonisolated static func decode(_ text: String) -> Outcome? {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
              let object = try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8)) as? [String: Any]
        else { return nil }
        if object["agent"] as? Bool == true { return .agent }
        if object["wait"] as? Bool == true { return .wait }
        let say = (object["say"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        // One action without the list around it ({"keys":"left"}), as gpt-oss sometimes answers.
        let bare = ["open_app", "open_url", "type", "keys"].contains { object[$0] != nil }
        guard let actions = object["actions"] as? [[String: Any]] ?? (bare ? [object] : nil) else {
            return say.isEmpty ? nil : .say(say)
        }
        var steps: [Step] = []
        for action in actions.prefix(10) {
            if let name = action["open_app"] as? String { steps.append(.openApp(name)) }
            else if let link = action["open_url"] as? String { steps.append(.openURL(link, app: action["app"] as? String)) }
            else if let text = action["type"] as? String { steps.append(.type(text)) }
            else if let combo = action["keys"] as? String { steps.append(.keys(combo)) }
            else if let seconds = action["wait"] as? Double { steps.append(.wait(seconds)) }
            else { return .agent } // a step it invented: the agent knows the real tools
        }
        // A return that types nothing first (after a link, say) does nothing useful and would send
        // the whole request to the slower agent (see `safe`): it is left out.
        steps = steps.indices.compactMap { index in
            if case .keys(let combo) = steps[index], ["return", "enter"].contains(combo.lowercased()) {
                guard index > 0, case .type = steps[index - 1] else { return nil }
            }
            return steps[index]
        }
        return .act(steps, say: say)
    }

    /// Steps Vesper may take on its own. Return sends messages and delete shortcuts lose work:
    /// voice alone isn't consent for that, so the agent (with its guard) decides instead.
    nonisolated static func safe(_ steps: [Step]) -> Bool {
        steps.indices.allSatisfy { index in
            let step = steps[index]
            // Return right after typing is a search; Vesper checks the field before pressing it.
            if case .keys(let combo) = step, ["return", "enter"].contains(combo.lowercased()),
               index > 0, case .type = steps[index - 1] { return true }
            switch step {
            case .openApp(let name): return !Guard.mentionsBlockedApp(name)
            case .openURL(let link, let app): return !Guard.mentionsBlockedApp(link + " " + (app ?? ""))
            case .type(let text): return !text.contains("\n") && text.count <= 500 && !Guard.mentionsBlockedApp(text)
            case .wait(let seconds): return seconds >= 0 && seconds <= 3
            case .keys(let combo):
                let parts = Set(combo.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) })
                let erases = !parts.isDisjoint(with: ["delete", "backspace", "forwarddelete"]) && parts.count > 1
                let sends = !parts.isDisjoint(with: ["return", "enter"])
                let quitsAll = parts.isSuperset(of: ["cmd", "shift", "q"]) || parts.isSuperset(of: ["cmd", "opt", "esc"])
                    || parts.isSuperset(of: ["cmd", "alt", "esc"])
                return MacTools.parse(combo) != nil && !erases && !sends && !quitsAll
            }
        }
    }

    /// For the log: what kind of steps, never what was typed.
    nonisolated static func kinds(_ steps: [Step]) -> String {
        steps.map { step in
            switch step {
            case .openApp: "open app"
            case .openURL: "open link"
            case .type: "type"
            case .keys: "keys"
            case .wait: "wait"
            }
        }.joined(separator: ", ")
    }

    /// For the screen, under their words: what was done, in a few words ("Searched “x” · google.com").
    nonisolated static func summary(_ steps: [Step]) -> String? {
        let parts = steps.compactMap { step -> String? in
            switch step {
            case .openApp(let name): return "Opened \(name)"
            case .openURL(let link, let app):
                guard let url = URL(string: link), let host = url.host() else { return "Opened a link" }
                let site = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                    .first { ["q", "search_query", "query", "k", "text"].contains($0.name) }?.value?
                    .replacingOccurrences(of: "+", with: " ") // form encoding: "+" is a space
                if let query = firstText(query) { return "Searched “\(query)” · \(site)" }
                return "Opened \(site)" + (app.map { " in \($0)" } ?? "")
            case .type(let text): return "Typed “\(text.count > 32 ? text.prefix(32) + "…" : text)”"
            case .keys, .wait: return nil
            }
        }
        return parts.isEmpty ? nil : parts.prefix(2).joined(separator: "  ·  ")
    }

    /// For the conversation memory, so "isme 2 aur jod" knows what happened.
    nonisolated static func describe(_ steps: [Step]) -> String {
        steps.map { step in
            switch step {
            case .openApp(let name): "opened \(name)"
            case .openURL(let link, let app): "opened \(link)" + (app.map { " in \($0)" } ?? "")
            case .type(let text): "typed \(text)"
            case .keys(let combo): "pressed \(combo)"
            case .wait: "waited"
            }
        }.joined(separator: ", ")
    }

    static func run(_ steps: [Step], hands: MacTools) async throws {
        if DryRun.on {
            Log.note("dry run: the reflex would have \(describe(steps))")
            return
        }
        for step in steps {
            try Task.checkCancellation()
            switch step {
            case .openApp(let name):
                _ = try await hands.openApp(name)
                await front(name)
            case .openURL(let link, let app):
                if let app {
                    _ = try await hands.openURL(link, in: app)
                    await front(app)
                } else {
                    _ = try await hands.openURL(link)
                }
            case .type(let text): _ = try await hands.type(text)
            case .keys(let combo) where ["return", "enter"].contains(combo.lowercased()):
                // Enter goes only into a one-line search or address field: never a message box, never a chat app.
                guard await hands.focusedFieldTakesSearch() else {
                    Log.note("reflex: typed, but return left for them (not a search field)")
                    return
                }
                _ = try await hands.key("return")
            case .keys(let combo): _ = try await hands.key(combo)
            case .wait(let seconds): try await Task.sleep(for: .seconds(min(seconds, 1.5)))
            }
        }
    }

    /// Keys typed before the app is in front land in the wrong window.
    private static func front(_ name: String) async {
        guard let url = MacTools.resolve(name) else { return }
        let id = MacTools.bundleID(of: url)
        for _ in 0..<40 where NSWorkspace.shared.frontmostApplication?.bundleIdentifier != id {
            try? await Task.sleep(for: .milliseconds(50))
        }
        // A window that just came forward takes keys a moment later.
        try? await Task.sleep(for: .milliseconds(150))
    }
}
