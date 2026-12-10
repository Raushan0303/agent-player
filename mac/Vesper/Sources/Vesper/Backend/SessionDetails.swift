import Foundation

/// The voice server enriches the brief with the agent's messages and the project's README.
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
        guard DashboardRoute.session(session.id) != nil else { return nil }
        func get<T: Decodable>(_ url: URL, as: T.Type) async throws -> T {
            let request = URLRequest(url: url, timeoutInterval: 1)
            let (data, response) = try await Transport.session.data(for: request)
            try Transport.validate(response)
            return try JSONDecoder().decode(T.self, from: data)
        }
        let url = await VoiceServer.base.appendingPathComponent("details").appendingPathComponent(session.id)
        if let detail = try? await get(url, as: Self.self) { return detail }
        guard !Task.isCancelled else { return nil }
        struct Short: Decodable {
            let brief: Brief?
            let firstPrompt, lastPrompt: String?
            struct Step: Decodable { let kind: String?; let t: Double? }
            let stepList: [Step]?
        }
        let fallback = API.request(.sessions).url!.appendingPathComponent(session.id)
        guard let short = try? await get(fallback, as: Short.self) else { return nil }
        let brief = short.brief?.stale == true ? nil : short.brief
        let links = reviewLinks(brief?.review).map(\.absoluteString)
        let stamp = short.stepList?.last(where: { $0.kind == "prompt" })?.t
        return Self(project: session.projectName, state: session.signal.rawValue, task: brief?.task,
                    goal: brief?.goal, now: brief?.headline, needs_the_user: brief?.ask,
                    options: brief?.needs_you?.options, review: brief?.review, next: brief?.next, after_goal: brief?.after_goal,
                    dependencies: brief?.dependencies, first_request: short.firstPrompt,
                    last_request: short.lastPrompt, last_request_at: stamp, links: links)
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
