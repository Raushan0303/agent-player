import AppKit
import WebKit

/// Vesper's voice server (agent-player/voice, Pipecat): started with the app,
/// stopped with it, on 127.0.0.1:7788 only.
@MainActor
final class VoiceServer {
    static let port = 7788
    static let base = URL(string: "http://127.0.0.1:\(port)")!
    private var process: Process?
    private(set) var ready = false
    private(set) var missing: [String] = []
    private var watch: Task<Void, Never>?

    /// agent-player/voice, found next to the .env the app already reads.
    private static var folder: URL? {
        Secrets.file?.deletingLastPathComponent().appendingPathComponent("voice")
    }

    func start() {
        watch?.cancel()
        watch = Task { [weak self] in
            guard let self else { return }
            if await check() { return } // Already running (e.g. started by hand).
            launch()
            for _ in 0..<60 {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                if await check() { return }
            }
            Log.note("voice server: not ready after 60 s")
        }
    }

    private func launch() {
        guard let folder = Self.folder else { Log.note("voice server: no agent-player folder"); return }
        let python = folder.appendingPathComponent(".venv/bin/python")
        let script = folder.appendingPathComponent("server.py")
        guard FileManager.default.isExecutableFile(atPath: python.path),
              FileManager.default.fileExists(atPath: script.path) else {
            Log.note("voice server: not installed at \(folder.path)")
            return
        }
        let logs = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Vesper")
        try? FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logFile = logs.appendingPathComponent("voice.log")
        FileManager.default.createFile(atPath: logFile.path, contents: nil)
        let process = Process()
        process.executableURL = python
        process.arguments = [script.path]
        process.currentDirectoryURL = folder
        var environment = ProcessInfo.processInfo.environment
        environment["PYTHONUNBUFFERED"] = "1"
        if let env = Secrets.file { environment["VESPER_ENV_FILE"] = env.path }
        process.environment = environment
        if let handle = try? FileHandle(forWritingTo: logFile) {
            process.standardOutput = handle
            process.standardError = handle
        }
        do {
            try process.run()
            self.process = process
            Log.note("voice server: started pid \(process.processIdentifier)")
        } catch {
            Log.note("voice server: launch failed \(error)")
        }
    }

    /// Ready means it answers and every key it needs is in agent-player/.env.
    @discardableResult
    func check() async -> Bool {
        struct Health: Decodable { let ok: Bool; let missing: [String] }
        var request = URLRequest(url: Self.base.appendingPathComponent("health"), timeoutInterval: 2)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, _) = try? await Transport.session.data(for: request),
              let health = try? JSONDecoder().decode(Health.self, from: data) else {
            ready = false
            return false
        }
        if health.missing != missing { Log.note("voice server: up, missing \(health.missing)") }
        missing = health.missing
        ready = health.ok
        return true
    }

    func stop() {
        watch?.cancel()
        process?.terminate()
        process = nil
    }
}

/// One spoken conversation, carried by WebRTC in a hidden web view. WebKit cancels
/// Vesper's own voice from the mic, so the user can talk over it and it stops.
@MainActor
final class VoiceCall: NSObject, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate {
    enum Event {
        case ready
        case userSpeaking(Bool)
        case botSpeaking(Bool)
        case heard(String, final: Bool)
        case action([String: String])
        case ended(String?)
    }

    var onEvent: (Event) -> Void = { _ in }
    private var window: NSPanel?
    private var web: WKWebView?
    private var loaded = false
    private var waiting: [String] = []
    private(set) var active = false

    func start(mic: Bool, silent: Bool = false) {
        active = true
        run("window.vesperCall.start({mic: \(mic), silent: \(silent)})")
    }

    func stop() {
        guard active else { return }
        active = false
        run("window.vesperCall.stop()")
    }

    func mic(_ on: Bool) {
        run("window.vesperCall.mic(\(on))")
    }

    /// A client message for the bot, e.g. the first sentence heard before the call was up.
    func say(_ type: String, _ data: [String: String]) {
        guard let json = try? JSONSerialization.data(withJSONObject: data),
              let text = String(data: json, encoding: .utf8) else { return }
        run("window.vesperCall.say(\(Self.quoted(type)), \(text))")
    }

    private static func quoted(_ text: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [text])
        return String(data: data ?? Data(), encoding: .utf8).map { String($0.dropFirst().dropLast()) } ?? "\"\""
    }

    private func run(_ script: String) {
        prepare()
        guard loaded, let web else { waiting.append(script); return }
        web.evaluateJavaScript(script + "; void 0") { _, error in
            if let error { Log.note("call js failed: \(error.localizedDescription)") }
        }
    }

    /// A 2×2 transparent panel: WebKit keeps capturing and playing only for a page
    /// that is on screen, and nobody can see or click this one.
    private func prepare() {
        guard web == nil else { return }
        let configuration = WKWebViewConfiguration()
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.userContentController.add(self, name: "vesper")
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 2, height: 2), configuration: configuration)
        web.uiDelegate = self
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        let screen = (NSScreen.main ?? NSScreen.screens.first)?.frame ?? .zero
        let panel = NSPanel(contentRect: CGRect(x: screen.minX, y: screen.minY, width: 2, height: 2),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        panel.contentView = web
        panel.orderFrontRegardless()
        self.web = web
        window = panel
        if Safety.allows(VoiceServer.base) { web.load(URLRequest(url: VoiceServer.base)) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, Safety.allows(url), url.host == "127.0.0.1",
              url.port == VoiceServer.port else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        let pending = waiting
        waiting.removeAll()
        for script in pending { run(script) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failedToLoad(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failedToLoad(error)
    }

    private func failedToLoad(_ error: Error) {
        Log.note("call page failed: \(error.localizedDescription)")
        teardown()
        if active { active = false; onEvent(.ended("The voice server isn’t running.")) }
    }

    /// The call page may use the mic; nothing else is ever loaded here.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        let local = origin.host == "127.0.0.1" && origin.port == VoiceServer.port && type == .microphone
        decisionHandler(local ? .grant : .deny)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
        switch type {
        case "loaded": break
        case "connected": Log.note("call connected")
        case "track": Log.note("call: Vesper's voice reached the app")
        case "ready": onEvent(.ready)
        case "user": onEvent(.userSpeaking(body["speaking"] as? Bool ?? false))
        case "bot": onEvent(.botSpeaking(body["speaking"] as? Bool ?? false))
        case "heard":
            onEvent(.heard(body["text"] as? String ?? "", final: body["final"] as? Bool ?? false))
        case "action":
            let data = body["data"] as? [String: Any] ?? [:]
            onEvent(.action(data.compactMapValues { $0 as? String }))
        case "disconnected":
            Log.note("call disconnected")
            if active { active = false; onEvent(.ended(nil)) }
        case "error":
            let text = body["message"] as? String ?? "unknown"
            Log.note("voice call reported an error")
            if active, text.hasPrefix("connect") { active = false; onEvent(.ended("I couldn’t start the voice call.")) }
        default: break
        }
    }

    private func teardown() {
        web?.configuration.userContentController.removeScriptMessageHandler(forName: "vesper")
        window?.orderOut(nil)
        web = nil
        window = nil
        loaded = false
        waiting.removeAll()
    }
}

/// `Vesper --call-test`: the real web view, the real server, one short muted call.
enum CallTest {
    @MainActor
    static func run() async -> Bool {
        let call = VoiceCall()
        var ready = false, spoke = false, stopped = false, action = false
        call.onEvent = { event in
            Log.note("call-test event: \(event)")
            switch event {
            case .ready: ready = true
            case .botSpeaking(let on): if on { spoke = true } else if spoke { stopped = true }
            case .action: action = true
            default: break
            }
        }
        call.start(mic: false, silent: true) // The room stays out of the test.
        for _ in 0..<60 where !(stopped && action) {
            try? await Task.sleep(for: .milliseconds(500))
        }
        // The hand-over: the mic comes on mid-call, as after the first sentence.
        call.mic(true)
        try? await Task.sleep(for: .seconds(3))
        call.stop()
        try? await Task.sleep(for: .seconds(1))
        Log.note("call-test result: ready=\(ready) spoke=\(spoke) finished=\(stopped) action=\(action)")
        return ready && spoke && stopped && action
    }
}
