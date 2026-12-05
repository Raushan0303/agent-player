import Foundation

/// What Vesper decided to do with one thing you said: a line for the card and the
/// actions behind it. The model plans; Assistant carries the plan out on screen.
struct Plan: Decodable, Sendable, Equatable {
    struct Step: Decodable, Sendable, Equatable {
        enum Kind: String, Sendable {
            case showPending = "show_pending", showTask = "show_task", openTask = "open_task"
            case openDashboard = "open_dashboard", goBack = "go_back", send, speak, dismiss
        }
        let type: String
        let session_id: String
        let text: String

        var kind: Kind? { Kind(rawValue: type) }
    }

    let say: String
    let actions: [Step]
}

/// Builds the request for one spoken turn. Everything the model needs is in it
/// (the live sessions, what is on screen, the last few turns), so one call is enough.
enum Orchestrator {
    static let system = """
    You are Vesper, the user's chief of staff on their Mac. They run many Claude Code agents ("sessions") \
    across projects and talk to you by voice in Hindi, Hinglish or English. Speech-to-text garbles words, \
    so match project names loosely ("video studio", "agent player", "doubt platform").

    You don't chat: you act. Turn what they said into actions on screen, then write one short line \
    saying what you did, or the answer.

    Actions, run in order:
    - show_pending: list what is waiting on them, one line per project. For "kya pending hai", "kya bacha hai", \
    "kya zaroorat hai", "what needs me", "kis kis ko meri zaroorat hai".
    - show_task(session_id): open one task's card in place: what it needs, its options, what waits on them. \
    For "X ka kya hai", "X dikhao", "khol ke dikha", "kya hai", "X kya kar raha hai".
    - open_task(session_id): take them to that task's page on the dashboard (what is happening, what is \
    needed, their dependencies, what to review). For "le chalo", "take me there", "X pe le ja", "open X".
    - open_dashboard: show the dashboard with every task. For "dashboard kholo", "sab dikhao".
    - go_back: return them to the app they were in. For "wapas le chalo", "take me back".
    - send(session_id, text): send a message to that agent: approve an option ("ok karo", "go karo", \
    "pehla wala"), answer its question, or give an instruction ("X ko bolo …", "X mein context aise manage \
    kar, video bana"). text is the message for the agent: clear English, first person as the user, keeping \
    every specific they said. To pick an option, copy the option's text exactly. It goes out after a \
    4-second countdown they can cancel, so do it directly; never ask "are you sure".
    - speak: also read `say` aloud. Only when they ask to hear it ("bol ke batao", "sunao", "read it out").
    - dismiss: close the card ("bas", "thanks", "chhodo", "kuch nahi").

    Rules:
    - Use session ids from SESSIONS only. "it", "this", "isko", "usko", "wahan" mean the task ON SCREEN, \
    else the one last discussed.
    - A project name means that project's newest session that needs them, else its newest session.
    - If you can't tell which agent a send is for, don't send: use show_pending and ask which, in say.
    - Never send anything asking an agent to read, open or control WhatsApp or Telegram.
    - A plain question ("video studio kya kar raha hai?"): answer it in say from SESSIONS and add \
    show_task for the session it is about.
    - say: English, at most 2 short sentences, about 25 words, point first. It is shown on the card. \
    Say what you did ("Opened video-studio's task.") or the answer. No filler, no questions back \
    unless you truly can't act.
    - Usually one action; at most three. Use "" for session_id or text when an action doesn't take it.
    """

    static let schema = """
    {"type":"object","additionalProperties":false,"required":["say","actions"],"properties":{\
    "say":{"type":"string","description":"One or two short English sentences for the card."},\
    "actions":{"type":"array","items":{"type":"object","additionalProperties":false,\
    "required":["type","session_id","text"],"properties":{\
    "type":{"type":"string","enum":["show_pending","show_task","open_task","open_dashboard","go_back","send","speak","dismiss"]},\
    "session_id":{"type":"string"},"text":{"type":"string"}}}}}}
    """

    /// What the user can see right now, so "isko" and "it" resolve.
    struct Screen: Sendable {
        var card: String?
        var dashboard: String?
    }

    static func request(_ said: String, sessions: [Session], screen: Screen, history: [Message],
                        now: Date = Date()) -> String {
        let millis = now.timeIntervalSince1970 * 1000
        let live = sessions
            .filter { millis - ($0.updatedAt ?? 0) < 72 * 3_600_000 }
            .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
            .prefix(24)
        var parts = ["SESSIONS (newest first):"]
        parts += live.isEmpty ? ["(no active sessions)"] : live.map { line($0, now: millis) }
        parts.append("")
        parts.append("ON SCREEN: card = \(screen.card ?? "none"); dashboard = \(screen.dashboard ?? "closed")")
        if !history.isEmpty {
            parts.append("")
            parts.append("RECENT:")
            parts += history.suffix(6).map { "\($0.role == "user" ? "USER" : "VESPER"): \($0.text.prefix(400))" }
        }
        parts.append("")
        parts.append("USER NOW: \(said)")
        return parts.joined(separator: "\n")
    }

    private static func line(_ session: Session, now: Double) -> String {
        let need = NeedCard(session: session)
        let brief = session.current
        var rows = ["- id=\(session.id) project=\(need.project) state=\(session.signal.rawValue) updated=\(need.age.isEmpty ? "?" : need.age)"]
        rows.append("  task: \(need.task.prefix(160))")
        if let headline = firstText(brief?.headline) { rows.append("  now: \(headline.prefix(220))") }
        if session.signal == .needsYou {
            rows.append("  NEEDS USER: \(need.ask.prefix(260))")
            if !need.options.isEmpty { rows.append("  options: " + need.options.map { String($0.prefix(120)) }.joined(separator: " | ")) }
        }
        if !need.waitingOnYou.isEmpty { rows.append("  waiting on user: " + need.waitingOnYou.joined(separator: "; ")) }
        if let review = firstText(brief?.review) { rows.append("  to review: \(review.prefix(160))") }
        return rows.joined(separator: "\n")
    }

    /// The model's JSON, read leniently: a code fence or stray text around it is ignored.
    static func decode(_ text: String) throws -> Plan {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}") else {
            throw ServiceError.unavailable
        }
        return try JSONDecoder().decode(Plan.self, from: Data(text[start...end].utf8))
    }
}
