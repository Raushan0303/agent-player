import Foundation

enum ServiceError: Error {
    case status(Int), invalidResponse, restricted, unknownProject, unavailable

    var explanation: String {
        switch self {
        case .restricted, .status(403): Safety.refusal
        case .unknownProject: "I couldn’t find that project in the current sessions."
        case .status(404): "There’s no previous app to go back to."
        case .status(502): "Agent Player couldn’t answer just now."
        default: "I couldn’t reach Agent Player. Check that it’s running on port 7777."
        }
    }
}

// Neither loopback requests nor authenticated voice requests may follow redirects.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum Transport {
    static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }()

    static func validate(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse else { throw ServiceError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else { throw ServiceError.status(http.statusCode) }
    }
}

enum API {
    enum Endpoint: String {
        case sessions, events, ask = "vesper/ask", back
    }

    static func request(_ endpoint: Endpoint, body: Data? = nil) -> URLRequest {
        let url = URL(string: "http://127.0.0.1:7777/api/" + endpoint.rawValue)!
        var request = URLRequest(url: url, timeoutInterval: endpoint == .ask ? 100 : 12)
        if let body {
            request.httpMethod = "POST"
            request.setValue("1", forHTTPHeaderField: "X-Agent-Player")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        return request
    }

    private static func send<T: Decodable>(_ request: URLRequest) async throws -> T {
        try Task.checkCancellation()
        let (data, response) = try await Transport.session.data(for: request)
        try Task.checkCancellation()
        try Transport.validate(response)
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func sessions() async throws -> [Session] {
        let result: SessionList = try await send(request(.sessions))
        return result.items
    }

    static func questionRequest(_ question: String, history: [Message]) throws -> URLRequest {
        guard !Safety.requestsAppControl(question) else { throw ServiceError.restricted }
        struct Question: Encodable { let q: String; let history: [Message] }
        let body = Question(q: String(question.prefix(2000)), history: Array(history.suffix(10)))
        return request(.ask, body: try JSONEncoder().encode(body))
    }

    static func ask(_ question: String, history: [Message]) async throws -> Answer {
        try await send(questionRequest(question, history: history))
    }

    /// Answers an agent the way the dashboard's reply box does. Only on-screen
    /// choices reach here, after a countdown the user can cancel.
    static func reply(to id: String, text: String, fork: Bool) async throws {
        if DryRun.on { Log.note("dry run: no reply sent to the session"); return }
        guard DashboardRoute.session(id) != nil,
              let url = URL(string: "http://127.0.0.1:7777/api/sessions/\(id)/command") else {
            throw ServiceError.unknownProject
        }
        struct Command: Encodable { let prompt: String; let mode: String; let fork: Bool }
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = "POST"
        request.setValue("1", forHTTPHeaderField: "X-Agent-Player")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Command(prompt: String(text.prefix(4000)), mode: "build", fork: fork))
        try Task.checkCancellation()
        let (_, response) = try await Transport.session.data(for: request)
        try Transport.validate(response)
    }

    private struct Navigation: Decodable { let ok: Bool }

    static func back() async throws {
        if DryRun.on { Log.note("dry run: didn't go back"); return }
        let result: Navigation = try await send(request(.back, body: Data("{}".utf8)))
        guard result.ok else { throw ServiceError.status(404) }
    }
}
