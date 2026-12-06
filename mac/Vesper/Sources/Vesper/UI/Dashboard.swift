import AppKit
import WebKit

/// Vesper's own dashboard window. Voice drives it: "le chalo" moves it to a task in
/// place, and what you say and what Vesper is doing show live beside the orb.
@MainActor
final class Dashboard: NSObject, WKNavigationDelegate {
    private var window: NSWindow?
    private var web: WKWebView?
    private var previous: NSRunningApplication?
    private var visited = false
    private var loaded = false
    var onError: (String) -> Void = { _ in }

    /// What the page shows live beside the orb. Encoded as JSON for `window.vesperLive`.
    struct Live: Encodable {
        var phase: String
        var heard: String?
        var doing: String?
        var answer: String?
    }

    var isOpen: Bool { window?.isVisible == true && window?.isMiniaturized == false }

    func show(id: String) throws {
        guard DashboardRoute.session(id) != nil else { throw ServiceError.unknownProject }
        open("#/s/" + id)
    }

    func home() {
        open("#/")
    }

    /// The route the page is on, e.g. "#/s/<id>", or nil when the window is closed.
    func route() async -> String? {
        guard isOpen, loaded, let web else { return nil }
        return try? await web.evaluateJavaScript("location.hash") as? String
    }

    func live(_ update: Live) {
        guard isOpen, loaded, let web,
              let data = try? JSONEncoder().encode(update), let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.vesperLive && window.vesperLive(\(json))", completionHandler: nil)
    }

    private func open(_ route: String) {
        guard let url = URL(string: "http://127.0.0.1:7777/" + route), Safety.allows(url) else { return }
        if let front = NSWorkspace.shared.frontmostApplication,
           front.processIdentifier != ProcessInfo.processInfo.processIdentifier {
            previous = front
        }
        visited = true
        let screen = NSScreen.main ?? NSScreen.screens.first
        let area = screen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1200, height: 800)
        let rect = area.insetBy(dx: min(40, area.width * 0.03), dy: min(28, area.height * 0.03))
        if window == nil {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            let page = WKWebView(frame: .zero, configuration: config)
            page.navigationDelegate = self
            page.underPageBackgroundColor = NSColor(red: 0.19, green: 0.125, blue: 0.24, alpha: 1)
            let panel = NSWindow(contentRect: rect,
                                 styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                                 backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.title = "Vesper"
            panel.titleVisibility = .hidden
            panel.titlebarAppearsTransparent = true
            panel.backgroundColor = NSColor(red: 0.19, green: 0.125, blue: 0.24, alpha: 1)
            panel.appearance = NSAppearance(named: .darkAqua)
            panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
            panel.contentView = page
            window = panel
            web = page
        }
        guard let window, let web else { return }
        if !window.isVisible { window.setFrame(rect, display: false) }
        if window.isMiniaturized { window.deminiaturize(nil) }
        if loaded, web.url.map(DashboardRoute.allows) == true {
            // Already on the dashboard: move it in place, no reload.
            let target = (try? JSONEncoder().encode(route)).flatMap { String(data: $0, encoding: .utf8) } ?? "\"#/\""
            web.evaluateJavaScript("window.vesperGo ? window.vesperGo(\(target)) : (location.hash = \(target))",
                                   completionHandler: nil)
        } else {
            loaded = false
            web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    func back() async throws {
        switch DashboardRoute.returnTarget(visited: visited, bundleID: previous?.bundleIdentifier) {
        case .backend:
            try await API.back()
        case .refused:
            throw ServiceError.restricted
        case .unavailable:
            throw ServiceError.status(404)
        case .previous:
            guard let previous, !previous.isTerminated,
                  previous.activate(options: []) else { throw ServiceError.status(404) }
            window?.orderOut(nil)
            self.previous = nil
            visited = false
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, DashboardRoute.allows(url) else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled, window?.isVisible == true else { return }
        onError("I couldn’t load the dashboard. Check Agent Player on port 7777.")
    }
}
