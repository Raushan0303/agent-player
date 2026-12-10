import Foundation

/// Agent Player's brief for one task, plus what the app reads itself: the agent's own last
/// messages (its log in ~/.claude/projects) and the project's README. No server of its own.
struct SessionDetails: Decodable, Equatable, Sendable {
    var project, state, task, goal, now, needs_the_user: String?
    var options: [String]?
    var review, next, after_goal: String?
    var dependencies: [Brief.Dependency]?
    var first_request, last_request: String?
    var last_request_at: Double?
    var agent_last_messages, links: [String]?
    var about_the_project: String?

    var safeLinks: [URL] {
        (links ?? []).compactMap { URL(string: $0) }.filter(Safety.allows)
    }

    var requestTime: Date? {
        last_request_at.map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    static func reviewLinks(_ text: String?) -> [URL] {
        guard let text else { return [] }
        return text.matches(of: /https?:\/\/[^\s)\]>"\x27\x60,]+/).compactMap {
            URL(string: String($0.output).trimmingCharacters(in: CharacterSet(charactersIn: ".;:")))
        }.filter(Safety.allows)
    }

    /// Reserve space for each source so a long README or log can't crowd out the decision.
    func context(id: String) -> String {
        var rows = ["id=\(id)"]
        func add(_ label: String, _ value: String?, _ limit: Int) {
            guard let text = firstText(value) else { return }
            rows.append("\(label): " + text.prefix(limit).split(whereSeparator: \.isWhitespace).joined(separator: " "))
        }
        add("project", project, 60)
        add("about", about_the_project, 150)
        add("first_request", first_request, 130)
        add("last_request", last_request, 160)
        add("now", now, 100)
        add("needs_the_user", needs_the_user, 110)
        add("options", options?.joined(separator: " | "), 170)
        for link in safeLinks.prefix(2) where link.absoluteString.count <= 300 {
            if rows.joined(separator: "\n").count + link.absoluteString.count < 1240 {
                rows.append("links: \(link.absoluteString)")
            }
        }
        let waiting = dependencies?.prefix(3).map {
            [$0.what, $0.on, $0.state].compactMap { $0 }.joined(separator: " · ")
        }
        add("dependencies", waiting?.joined(separator: ", "), 130)
        add("agent", agent_last_messages?.last, 260)
        add("next", firstText(next, after_goal), 100)
        add("goal", firstText(goal, task), 100)
        add("review", review, 100)
        for message in (agent_last_messages ?? []).dropLast().reversed() { add("earlier", message, 140) }
        return String(rows.joined(separator: "\n").prefix(1500))
    }

    @concurrent
    static func fetch(_ session: Session) async -> Self? {
        // The id is letters, digits, "-" and "_" only, so it is safe in a URL and a file name.
        guard DashboardRoute.session(session.id) != nil else { return nil }
        struct Full: Decodable {
            let brief: Brief?
            let goal, firstPrompt, lastPrompt: String?
            struct Step: Decodable { let kind: String?; let t: Double? }
            let stepList: [Step]?
        }
        let url = API.request(.sessions).url!.appendingPathComponent(session.id)
        guard let (data, response) = try? await Transport.session.data(for: URLRequest(url: url, timeoutInterval: 1)),
              (try? Transport.validate(response)) != nil,
              let full = try? JSONDecoder().decode(Full.self, from: data), !Task.isCancelled else { return nil }
        let brief = full.brief?.stale == true ? nil : full.brief
        let messages = agentMessages(session.id)
        var links: [String] = []
        for source in messages.reversed() + [brief?.review, brief?.headline].compactMap({ $0 }) {
            for link in reviewLinks(source).map(\.absoluteString) where !links.contains(link) { links.append(link) }
        }
        return Self(project: session.projectName, state: session.signal.rawValue,
                    task: firstText(brief?.task, session.title), goal: firstText(brief?.goal, full.goal),
                    now: brief?.headline, needs_the_user: firstText(brief?.ask, session.attention?.text),
                    options: brief?.needs_you?.options, review: brief?.review, next: brief?.next, after_goal: brief?.after_goal,
                    dependencies: brief?.dependencies, first_request: full.firstPrompt.map { String($0.prefix(400)) },
                    last_request: full.lastPrompt.map { String($0.prefix(400)) },
                    last_request_at: full.stepList?.last(where: { $0.kind == "prompt" })?.t,
                    agent_last_messages: messages.map { String($0.prefix(900)) }, links: Array(links.prefix(6)),
                    about_the_project: about(session.cwd))
    }

    /// The agent's last few messages to the user, from the end of its own log.
    static func agentMessages(_ id: String, count: Int = 3) -> [String] {
        let projects = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".claude/projects")
        guard let folders = try? FileManager.default.contentsOfDirectory(at: projects, includingPropertiesForKeys: nil) else { return [] }
        for folder in folders {
            let log = folder.appendingPathComponent(id + ".jsonl")
            guard let file = try? FileHandle(forReadingFrom: log) else { continue }
            defer { try? file.close() }
            let size = (try? file.seekToEnd()) ?? 0
            try? file.seek(toOffset: size > 600_000 ? size - 600_000 : 0)
            return agentMessages(in: (try? file.readToEnd()) ?? Data(), count: count)
        }
        return []
    }

    /// Main-thread assistant text of more than 40 characters, oldest first.
    static func agentMessages(in log: Data, count: Int = 3) -> [String] {
        var texts: [String] = []
        for line in log.split(separator: UInt8(ascii: "\n")).reversed() where texts.count < count {
            guard let entry = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
                  entry["type"] as? String == "assistant", entry["isSidechain"] as? Bool != true,
                  let blocks = (entry["message"] as? [String: Any])?["content"] as? [[String: Any]] else { continue }
            let text = blocks.filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }
                .joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if text.count > 40 { texts.append(text) }
        }
        return texts.reversed()
    }

    /// The start of the project's README (or CLAUDE.md).
    static func about(_ cwd: String?) -> String? {
        guard let cwd, !cwd.isEmpty else { return nil }
        for name in ["README.md", "CLAUDE.md", "readme.md"] {
            let path = URL(fileURLWithPath: cwd).appendingPathComponent(name)
            guard let file = try? FileHandle(forReadingFrom: path) else { continue }
            defer { try? file.close() }
            let data = (try? file.read(upToCount: 1200)) ?? Data()
            return String(decoding: data, as: UTF8.self)
        }
        return nil
    }
}

extension SessionIndex {
    func subjects(_ words: String, cardID: String? = nil, lastID: String? = nil) -> [Session] {
        let names = VoiceCommand.mentions(words, projects: projects)
        let named = names.prefix(3).compactMap { match in
            sessions.values.filter { $0.projectName == match.name }
                .max { ($0.updatedAt ?? 0) < ($1.updatedAt ?? 0) }
        }
        if !named.isEmpty { return named }
        return [cardID, lastID].compactMap { $0.flatMap { sessions[$0] } }.prefix(1).map { $0 }
    }
}

/// A speculative read and a later plan share the same task. An old response can never
/// populate the entry for a newer revision of the same session.
@MainActor
final class DetailCache {
    private struct Entry {
        let revision: Double?
        let fetched: TimeInterval
        let task: Task<SessionDetails?, Never>
        var value: SessionDetails?

        func valid(_ session: Session, now: TimeInterval) -> Bool {
            revision == session.updatedAt && now - fetched < 120
        }
    }
    private var entries: [String: Entry] = [:]
    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    var onUpdate: (String) -> Void = { _ in }

    func cached(_ session: Session) -> SessionDetails? {
        guard let entry = entries[session.id], entry.valid(session, now: now) else { return nil }
        return entry.value
    }

    @discardableResult
    func prefetch(_ session: Session) -> Task<SessionDetails?, Never> {
        if let entry = entries[session.id], entry.valid(session, now: now) { return entry.task }
        let stamp = now
        entries = entries.filter { stamp - $0.value.fetched < 120 }
        entries[session.id]?.task.cancel()
        let task = Task { [weak self] () -> SessionDetails? in
            let detail = await SessionDetails.fetch(session)
            guard let self, !Task.isCancelled, entries[session.id]?.fetched == stamp else { return nil }
            if let detail {
                entries[session.id]?.value = detail
                onUpdate(session.id)
            } else {
                entries[session.id] = nil
            }
            return detail
        }
        entries[session.id] = Entry(revision: session.updatedAt, fetched: stamp, task: task)
        return task
    }

    func load(_ subjects: [Session]) async -> [String: SessionDetails] {
        let requests = subjects.prefix(3).map { ($0.id, prefetch($0)) }
        var result: [String: SessionDetails] = [:]
        for (id, task) in requests { result[id] = await task.value }
        return result
    }
}
