import Foundation

enum FeedEvent: Sendable {
    case sessions([Session], full: Bool)
    case attention(Attention)
    case connection(Bool)
}

enum SSE {
    private struct Envelope: Decodable {
        let type: String
        let items: [Session]?
        let full: Bool?
    }

    // Agent Player emits one JSON object per data line. Ignore pings, retry directives
    // and event types that don't carry session or notification state.
    static func parse(_ line: String) -> FeedEvent? {
        guard line.hasPrefix("data:") else { return nil }
        let data = Data(line.utf8.dropFirst(5))
        let decoder = JSONDecoder()
        guard let event = try? decoder.decode(Envelope.self, from: data) else { return nil }
        switch event.type {
        case "sessions":
            guard let items = event.items else { return nil }
            return .sessions(items, full: event.full ?? false)
        case "attention":
            guard let note = try? decoder.decode(Attention.self, from: data) else { return nil }
            return .attention(note)
        default: return nil
        }
    }

    @concurrent
    static func watch(deliver: @MainActor @Sendable (FeedEvent) -> Void) async {
        var retry = 2
        while !Task.isCancelled {
            do {
                var request = API.request(.events)
                request.timeoutInterval = 45 // Server sends a heartbeat every 15 s.
                request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                let (bytes, response) = try await Transport.session.bytes(for: request)
                defer { bytes.task.cancel() }
                try Transport.validate(response)
                let snapshot = try await API.sessions()
                try Task.checkCancellation()
                await deliver(.sessions(snapshot, full: true))
                await deliver(.connection(true))
                retry = 2
                for try await line in bytes.lines {
                    try Task.checkCancellation()
                    if let event = parse(line) { await deliver(event) }
                }
            } catch is CancellationError { return }
            catch { /* Reconnect and reconcile against a fresh snapshot. */ }
            if Task.isCancelled { return }
            await deliver(.connection(false))
            do { try await Task.sleep(for: .seconds(retry)) } catch { return }
            retry = min(retry * 2, 30)
        }
    }
}
