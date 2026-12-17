import Foundation
import CoreFoundation

/// What the computer agent's answer looks like on a card: a title, a line under it and one body.
/// The agent adds it as a last `VISUAL: {json}` line, which is never spoken. Display only:
/// nothing here is an action, a link or a command.
struct AnswerVisual: Equatable, Sendable {
    struct Fact: Equatable, Sendable { let label, value: String }
    struct Event: Equatable, Sendable { let when, what: String }
    struct Row: Equatable, Sendable { let label: String; let values: [String] }

    enum Body: Equatable, Sendable {
        case facts([Fact])
        case timeline([Event])
        case numbers([NeedVisual.Metric])
        case compare(columns: [String], rows: [Row])
        case steps([String])
    }

    let title: String
    let subtitle: String
    let symbol: String
    let body: Body

    static let marker = "VISUAL:"

    var kindName: String {
        switch body {
        case .facts: "facts"
        case .timeline: "timeline"
        case .numbers: "numbers"
        case .compare: "compare"
        case .steps: "steps"
        }
    }

    /// The spoken part and the visual, from the agent's final message.
    static func split(_ reply: String) -> (spoken: String, visual: AnswerVisual?) {
        guard let range = reply.range(of: marker, options: .backwards) else { return (reply, nil) }
        let spoken = reply[..<range.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        let json = reply[range.upperBound...]
        guard let start = json.firstIndex(of: "{"), let end = json.lastIndex(of: "}"),
              let object = try? JSONSerialization.jsonObject(with: Data(json[start...end].utf8)) else {
            return (spoken, nil)
        }
        return (spoken, decode(object))
    }

    /// One line of display text: no links, no control characters, never longer than `limit`.
    private static func text(_ raw: Any?, limit: Int, allowEmpty: Bool = false) -> String? {
        guard let raw = raw as? String else { return allowEmpty ? "" : nil }
        let line = raw.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        guard !line.contains("://"), !line.lowercased().contains("www."),
              line.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { return nil }
        if line.isEmpty { return allowEmpty ? "" : nil }
        return line.count > limit ? String(line.prefix(limit - 1)).trimmingCharacters(in: .whitespaces) + "…" : line
    }

    private static func number(_ raw: Any?) -> Double? {
        guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }

    static func decode(_ raw: Any?) -> AnswerVisual? {
        guard let object = raw as? [String: Any], let kind = object["kind"] as? String,
              let title = text(object["title"], limit: 48) else { return nil }
        let subtitle = text(object["subtitle"], limit: 90, allowEmpty: true) ?? ""
        let symbol = (object["symbol"] as? String).flatMap { $0.range(of: #"^[a-z0-9.]{1,40}$"#, options: .regularExpression) != nil ? $0 : nil }
            ?? "sparkles"
        func list(_ key: String, cap: Int) -> [[String: Any]] {
            Array((object[key] as? [Any] ?? []).compactMap { $0 as? [String: Any] }.prefix(cap * 2))
        }
        let body: Body
        switch kind {
        case "facts":
            let facts = list("facts", cap: 6).compactMap { item -> Fact? in
                guard let label = text(item["label"], limit: 22), let value = text(item["value"], limit: 44) else { return nil }
                return Fact(label: label, value: value)
            }.prefix(6)
            guard facts.count >= 2 else { return nil }
            body = .facts(Array(facts))
        case "timeline":
            let events = list("events", cap: 6).compactMap { item -> Event? in
                guard let when = text(item["when"], limit: 16), let what = text(item["what"], limit: 70) else { return nil }
                return Event(when: when, what: what)
            }.prefix(6)
            guard events.count >= 2 else { return nil }
            body = .timeline(Array(events))
        case "numbers":
            let metrics = list("metrics", cap: 4).compactMap { item -> NeedVisual.Metric? in
                guard let label = text(item["label"], limit: 24), let value = number(item["value"]) else { return nil }
                let unit = text(item["unit"], limit: 10, allowEmpty: true) ?? ""
                return NeedVisual.Metric(label: label, value: value, max: number(item["max"]).flatMap { $0 > 0 ? $0 : nil }, unit: unit)
            }.prefix(4)
            guard !metrics.isEmpty else { return nil }
            body = .numbers(Array(metrics))
        case "compare":
            let columns = (object["columns"] as? [Any] ?? []).compactMap { text($0, limit: 18) }.prefix(3)
            guard columns.count >= 2 else { return nil }
            let rows = list("rows", cap: 5).compactMap { item -> Row? in
                guard let label = text(item["label"], limit: 18) else { return nil }
                let values = (item["values"] as? [Any] ?? []).compactMap { text($0, limit: 24) }
                return values.count == columns.count ? Row(label: label, values: values) : nil
            }.prefix(5)
            guard rows.count >= 1 else { return nil }
            body = .compare(columns: Array(columns), rows: Array(rows))
        case "steps":
            let steps = (object["steps"] as? [Any] ?? []).compactMap { text($0, limit: 80) }.prefix(5)
            guard steps.count >= 2 else { return nil }
            body = .steps(Array(steps))
        default:
            return nil
        }
        return AnswerVisual(title: title, subtitle: subtitle, symbol: symbol, body: body)
    }

    /// The agent's instruction, kept beside the decoder so the two never drift.
    static let prompt = """
    Seeing it: when your spoken answer gives information worth seeing (a person, place, thing or event, \
    figures, a comparison, a sequence of steps, a short history), end your final message with one more \
    line: VISUAL: followed by compact JSON in English. It appears as a card on the user's screen and is \
    never spoken. Pick the one kind that shows it best:
    {"kind":"facts","title":"Mahatma Gandhi","subtitle":"Leader of India's independence movement","symbol":"person.fill",\
    "facts":[{"label":"Born","value":"2 October 1869"},{"label":"Birthplace","value":"Porbandar, Gujarat"}]}
    {"kind":"timeline","title":"...","subtitle":"...","symbol":"clock","events":[{"when":"1915","what":"Returns to India"}]}
    {"kind":"numbers","title":"...","subtitle":"...","symbol":"chart.bar","metrics":[{"label":"Price","value":67250,"unit":"$"}]}
    {"kind":"compare","title":"...","subtitle":"...","symbol":"square.split.2x1","columns":["iPhone 17","Pixel 10"],\
    "rows":[{"label":"Price","values":["$799","$699"]}]}
    {"kind":"steps","title":"...","subtitle":"...","symbol":"list.number","steps":["...","..."]}
    facts 2–6, events 2–6, metrics 1–4 (numbers only, optional "max" for a gauge), compare 2–3 columns and \
    1–5 rows, steps 2–5. Labels a word or two, values short. symbol: an SF Symbols name that fits. Only facts \
    you are sure of or found; no links, paths, code or the user's words. No VISUAL after DONE or SKIP, when you \
    ask them something, or for an opinion with nothing to show.
    """
}
