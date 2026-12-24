import AppKit
import WebKit

/// Agent Player on the desktop: Vesper Core (http://127.0.0.1:7777) in its own window, with a
/// Dock icon, a menu bar and keyboard shortcuts. If the local server isn't running, the app starts
/// it in its own session and leaves it running when the app quits, because Vesper needs it too.
///
/// Deep links: agentplayer://projects (the start page), agentplayer://fleet, agentplayer://p/<project>, agentplayer://s/<session id>.
@main
@MainActor
final class AgentPlayer: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    private static let shared = AgentPlayer()

    static func main() {
        let app = NSApplication.shared
        app.delegate = shared
        app.setActivationPolicy(.regular)
        app.run()
    }

    private static let base = "http://127.0.0.1:7777/"
    private static let obsidian = NSColor(red: 0.02, green: 0.027, blue: 0.043, alpha: 1)

    /// The agent-player folder: written into Info.plist when the app is bundled.
    private static let root: URL = {
        if let path = Bundle.main.object(forInfoDictionaryKey: "AgentPlayerRoot") as? String, !path.isEmpty {
            return URL(fileURLWithPath: path, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("personal/agent-player", isDirectory: true)
    }()

    private var window: NSWindow?
    private var web: WKWebView?
    /// Where to land once the Core has loaded: the Projects page, one channel per project.
    private var pending = "#/c"
    /// The Core page is on screen (not the starting or the failure screen).
    private var onCore = false
    private var booting = false
    private var failures = 0

    // MARK: Launch

    func applicationWillFinishLaunching(_ notification: Notification) {
        // One Agent Player only: a second copy (another path, same app) hands over to the first.
        let me = ProcessInfo.processInfo.processIdentifier
        if let id = Bundle.main.bundleIdentifier,
           let other = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: { $0.processIdentifier != me }) {
            other.activate(options: [])
            exit(0)
        }
        buildMenu()
        _ = ensureWindow()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        showWindow()
        Task { await boot() }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { showWindow() }
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls { handle(url) }
        showWindow()
    }

    /// Load the Core, starting the server first when nothing answers on port 7777.
    private func boot() async {
        guard !booting else { return }
        booting = true
        defer { booting = false }
        if await Self.serverUp() { loadCore(); return }
        screen(title: "Starting Agent Player", detail: "Bringing up the local server for your agents…", busy: true)
        guard startServer() else {
            failed("The server script wasn’t found at \(Self.root.path)/run.sh.")
            return
        }
        let deadline = Date().addingTimeInterval(45)
        while Date() < deadline {
            try? await Task.sleep(for: .milliseconds(400))
            if await Self.serverUp() { loadCore(); return }
        }
        failed("The server didn’t answer on port 7777. In Terminal: cd \(Self.root.path) && ./run.sh")
    }

    private static func serverUp() async -> Bool {
        guard let url = URL(string: base) else { return false }
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            return (response as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    /// Run agent-player/run.sh in a session of its own, so it outlives this window.
    private func startServer() -> Bool {
        let script = Self.root.appendingPathComponent("run.sh").path
        guard FileManager.default.isExecutableFile(atPath: script) else { return false }
        var environment = ProcessInfo.processInfo.environment
        environment["__CFBundleIdentifier"] = nil
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        // Apps start with a bare PATH; the server finds `claude` in ~/.local/bin.
        environment["PATH"] = [home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin",
                               environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"].joined(separator: ":")
        var attributes: posix_spawnattr_t?
        posix_spawnattr_init(&attributes)
        defer { posix_spawnattr_destroy(&attributes) }
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID | POSIX_SPAWN_CLOEXEC_DEFAULT))
        var actions: posix_spawn_file_actions_t?
        posix_spawn_file_actions_init(&actions)
        defer { posix_spawn_file_actions_destroy(&actions) }
        posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
        posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0)
        var pid: pid_t = 0
        let status = Self.withCStrings(["/bin/bash", script]) { argv in
            Self.withCStrings(environment.map { "\($0.key)=\($0.value)" }) { envp in
                posix_spawn(&pid, "/bin/bash", &actions, &attributes, argv, envp)
            }
        }
        return status == 0
    }

    private static func withCStrings<R>(_ strings: [String], _ body: (UnsafePointer<UnsafeMutablePointer<CChar>?>) -> R) -> R {
        let pointers: [UnsafeMutablePointer<CChar>?] = strings.map { strdup($0) } + [nil]
        defer { for pointer in pointers { free(pointer) } }
        return pointers.withUnsafeBufferPointer { body($0.baseAddress!) }
    }

    // MARK: Window

    @discardableResult
    private func ensureWindow() -> NSWindow {
        if let window { return window }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.applicationNameForUserAgent = "AgentPlayerDesktop/1.0"
        Self.allowFullFrameRate(config.preferences)
        let page = WKWebView(frame: .zero, configuration: config)
        page.navigationDelegate = self
        page.uiDelegate = self
        page.allowsBackForwardNavigationGestures = true
        page.isInspectable = true
        // Obsidian from the first frame: no white flash before the page paints.
        page.setValue(false, forKey: "drawsBackground")
        page.underPageBackgroundColor = Self.obsidian

        let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let size = CGSize(width: min(1680, area.width * 0.9), height: min(1050, area.height * 0.9))
        let rect = CGRect(x: area.midX - size.width / 2, y: area.midY - size.height / 2, width: size.width, height: size.height)
        let window = NSWindow(contentRect: rect, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = "Agent Player"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.backgroundColor = Self.obsidian
        window.appearance = NSAppearance(named: .darkAqua)
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        // Narrower than 820 px the page switches to the phone task list.
        window.contentMinSize = CGSize(width: 1000, height: 660)
        window.collectionBehavior = [.fullScreenPrimary]
        window.contentView = page
        window.delegate = self
        if !window.setFrameUsingName("AgentPlayer.main") { window.setFrame(rect, display: false) }
        window.setFrameAutosaveName("AgentPlayer.main")
        self.window = window
        self.web = page
        screen(title: "Agent Player", detail: "Opening Vesper Core…", busy: true)
        return window
    }

    private func showWindow() {
        let window = ensureWindow()
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    private func loadCore() {
        guard let web, let url = URL(string: Self.base + pending) else { return }
        onCore = false
        web.load(URLRequest(url: url))
    }

    /// Move the Core to a route in place, or remember it until the Core has loaded.
    private func go(_ route: String) {
        pending = route
        guard onCore, let web,
              let data = try? JSONEncoder().encode(route), let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.vesperGo ? window.vesperGo(\(json)) : (location.hash = \(json))", completionHandler: nil)
    }

    private func run(_ script: String) {
        guard onCore, let web else { return }
        web.evaluateJavaScript(script, completionHandler: nil)
    }

    private func handle(_ url: URL) {
        guard url.scheme?.lowercased() == "agentplayer" else { return }
        let parts = url.pathComponents.filter { $0 != "/" }
        switch url.host?.lowercased() {
        case "retry":
            failures = 0
            Task { await boot() }
        case "p":
            if let name = parts.first, let route = Self.projectRoute(name) { go(route) }
        case "s":
            if let id = parts.first, Self.isSessionID(id) { go("#/s/" + id) }
        case "fleet", "machine":
            go("#/")
        default:
            go("#/c")
        }
    }

    private static func projectRoute(_ name: String) -> String? {
        var allowed = CharacterSet()
        allowed.insert(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~")
        guard !name.isEmpty, name.utf8.count <= 200,
              let encoded = name.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return "#/p/" + encoded
    }

    private static func isSessionID(_ id: String) -> Bool {
        (6...80).contains(id.count) && id.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    }

    private static func isLocal(_ url: URL?) -> Bool {
        guard let url, url.scheme == "http", url.port == 7777 else { return false }
        return url.host == "127.0.0.1" || url.host == "localhost"
    }

    // MARK: Starting and failure screens

    private func screen(title: String, detail: String, busy: Bool, retry: Bool = false) {
        let dot = busy ? "animation:pulse 1.2s ease-in-out infinite"
                       : "background:#f59e0b;box-shadow:0 0 26px #f59e0b"
        let html = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;height:100%;background:#05070b;color:#f4f1ea;font:300 15px -apple-system,system-ui,sans-serif;-webkit-user-select:none;cursor:default}
        body{display:grid;place-items:center;background-image:radial-gradient(circle at 50% 46%,rgba(45,212,191,.09),transparent 40%)}
        main{text-align:center;padding:0 40px}
        .dot{width:12px;height:12px;margin:0 auto 26px;border-radius:50%;background:#2dd4bf;box-shadow:0 0 26px #2dd4bf;\(dot)}
        @keyframes pulse{50%{transform:scale(.55);opacity:.45}}
        h1{margin:0 0 12px;font:400 12px ui-monospace,Menlo,monospace;letter-spacing:.22em;text-transform:uppercase}
        p{margin:0 auto;color:#94a3b8;max-width:520px;line-height:1.6;-webkit-user-select:text;cursor:text}
        a{display:inline-block;margin-top:28px;padding:10px 20px;border:1px solid rgba(148,163,184,.32);border-radius:999px;color:#f4f1ea;text-decoration:none;font:400 11px ui-monospace,Menlo,monospace;letter-spacing:.16em;text-transform:uppercase}
        a:hover{border-color:#2dd4bf}
        </style></head><body><main><div class="dot"></div><h1>\(title)</h1><p>\(detail)</p>\(retry ? "<a href=\"agentplayer://retry\">Try again</a>" : "")</main></body></html>
        """
        onCore = false
        web?.loadHTMLString(html, baseURL: nil)
    }

    private func failed(_ detail: String) {
        screen(title: "Agent Player isn’t running", detail: detail, busy: false, retry: true)
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url else { return .cancel }
        switch url.scheme?.lowercased() {
        case "about"?:
            return .allow
        case "agentplayer"?:
            handle(url)
            return .cancel
        case "http"?, "https"?, "mailto"?:
            if Self.isLocal(url) { return .allow }
            NSWorkspace.shared.open(url)
            return .cancel
        default:
            return .cancel
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if Self.isLocal(url) { webView.load(action.request) }
            else if url.scheme == "http" || url.scheme == "https" { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard Self.isLocal(webView.url) else { return }
        onCore = true
        failures = 0
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        // The server went away: start it again, or say what's wrong after a few tries.
        failures += 1
        if failures > 3 {
            failed("The Core page didn’t load: \(error.localizedDescription)")
        } else {
            Task { await boot() }
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loadCore()
    }

    // MARK: Menu

    private func buildMenu() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title: title)
            item.submenu = menu
            bar.addItem(item)
            return menu
        }
        func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String = "",
                 _ modifiers: NSEvent.ModifierFlags = .command, mine: Bool = false) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            if mine { item.target = self }
            menu.addItem(item)
        }

        let app = menu("Agent Player")
        add(app, "About Agent Player", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "", [])
        app.addItem(.separator())
        add(app, "Hide Agent Player", #selector(NSApplication.hide(_:)), "h")
        add(app, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
        add(app, "Show All", #selector(NSApplication.unhideAllApplications(_:)), "", [])
        app.addItem(.separator())
        add(app, "Quit Agent Player", #selector(NSApplication.terminate(_:)), "q")

        let file = menu("File")
        add(file, "Close Window", #selector(NSWindow.performClose(_:)), "w")

        let edit = menu("Edit")
        add(edit, "Undo", Selector(("undo:")), "z")
        add(edit, "Redo", Selector(("redo:")), "z", [.command, .shift])
        edit.addItem(.separator())
        add(edit, "Cut", #selector(NSText.cut(_:)), "x")
        add(edit, "Copy", #selector(NSText.copy(_:)), "c")
        add(edit, "Paste", #selector(NSText.paste(_:)), "v")
        add(edit, "Select All", #selector(NSText.selectAll(_:)), "a")
        edit.addItem(.separator())
        add(edit, "Find a Project…", #selector(findProject), "f", mine: true)

        let view = menu("View")
        add(view, "Fleet Core", #selector(showFleet), "1", mine: true)
        add(view, "Project Wheel", #selector(showWheel), "2", mine: true)
        add(view, "Work Tree", #selector(showTree), "3", mine: true)
        view.addItem(.separator())
        add(view, "Replay Launch", #selector(replayLaunch), "l", mine: true)
        add(view, "Reload", #selector(reloadPage), "r", mine: true)
        view.addItem(.separator())
        add(view, "Actual Size", #selector(actualSize), "0", mine: true)
        add(view, "Zoom In", #selector(zoomIn), "=", mine: true)
        add(view, "Zoom Out", #selector(zoomOut), "-", mine: true)

        let go = menu("Go")
        add(go, "Back", #selector(goBack), "[", mine: true)
        add(go, "Forward", #selector(goForward), "]", mine: true)

        let windows = menu("Window")
        add(windows, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
        add(windows, "Zoom", #selector(NSWindow.performZoom(_:)), "", [])
        windows.addItem(.separator())
        add(windows, "Bring All to Front", #selector(NSApplication.arrangeInFront(_:)), "", [])

        NSApp.mainMenu = bar
        NSApp.windowsMenu = windows
    }

    @objc private func showFleet() { go("#/") }
    @objc private func showWheel() { run("document.getElementById('tab-wheel')?.click()") }
    @objc private func showTree() { run("document.getElementById('tab-tree')?.click()") }
    @objc private func findProject() { run("document.getElementById('search')?.focus()") }
    @objc private func replayLaunch() { run("document.getElementById('replay')?.click()") }
    @objc private func goBack() { web?.goBack() }
    @objc private func goForward() { web?.goForward() }
    @objc private func actualSize() { web?.pageZoom = 1 }
    @objc private func zoomIn() { if let web { web.pageZoom = min(2, web.pageZoom + 0.1) } }
    @objc private func zoomOut() { if let web { web.pageZoom = max(0.6, web.pageZoom - 0.1) } }

    @objc private func reloadPage() {
        failures = 0
        if onCore { web?.reload() } else { Task { await boot() } }
    }

    // MARK: Frame rate

    /// WebKit holds page animation near 60 fps by default. On a 120 Hz display the Core's particles
    /// can use every frame: turn that preference off when this WebKit exposes it, else change nothing.
    private static func allowFullFrameRate(_ preferences: WKPreferences) {
        let list = NSSelectorFromString("_features")
        let set = NSSelectorFromString("_setEnabled:forFeature:")
        let key = NSSelectorFromString("key")
        let type: AnyObject = WKPreferences.self
        guard type.responds(to: list), preferences.responds(to: set),
              let features = type.perform(list)?.takeUnretainedValue() as? [NSObject] else { return }
        for feature in features where feature.responds(to: key) {
            guard (feature.value(forKey: "key") as? String) == "PreferPageRenderingUpdatesNear60FPSEnabled" else { continue }
            typealias Setter = @convention(c) (AnyObject, Selector, Bool, AnyObject) -> Void
            let setter = unsafeBitCast(preferences.method(for: set), to: Setter.self)
            setter(preferences, set, false, feature)
        }
    }
}
