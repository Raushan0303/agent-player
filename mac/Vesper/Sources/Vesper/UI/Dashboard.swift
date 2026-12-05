import AppKit
import WebKit

@MainActor
final class Dashboard: NSObject, WKNavigationDelegate {
    private var window: NSWindow?
    private var web: WKWebView?
    private var previous: NSRunningApplication?
    private var visited = false
    var onError: (String) -> Void = { _ in }

    func show(id: String) throws {
        guard let url = DashboardRoute.session(id) else { throw ServiceError.unknownProject }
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
            let panel = NSWindow(contentRect: rect, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                                 backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.title = "Vesper"
            panel.appearance = NSAppearance(named: .darkAqua)
            panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
            panel.contentView = page
            window = panel
            web = page
        }
        guard let window, let web else { return }
        if !window.isVisible { window.setFrame(rect, display: false) }
        if window.isMiniaturized { window.deminiaturize(nil) }
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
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
            web?.stopLoading()
            self.previous = nil
            visited = false
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let url = action.request.url, DashboardRoute.allows(url) else { return .cancel }
        return .allow
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled, window?.isVisible == true else { return }
        onError("I couldn’t load the dashboard. Check Agent Player on port 7777.")
    }
}
