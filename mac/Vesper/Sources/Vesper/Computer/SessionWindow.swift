import AppKit
import ApplicationServices

/// Where a Claude session runs: an editor window with its folder open (VS Code and its kin:
/// Cursor, Windsurf, which this Mac calls Devin), the Claude app, or a terminal.
/// "Agent player ki window pe le chal" means that window, not a page about it.
@MainActor
enum SessionWindow {
    enum Outcome: Equatable {
        case raised(app: String)
        case opened(app: String) // the editor was running without this folder: opened it there
    }

    private static let browsers: Set<String> = [
        "com.google.Chrome", "com.apple.Safari", "company.thebrowser.Browser", "org.mozilla.firefox",
        "com.brave.Browser", "com.microsoft.edgemac", "com.operasoftware.Opera", "com.vivaldi.Vivaldi"
    ]
    private static let terminals: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.Warp-Stable",
        "net.kovidgoyal.kitty", "com.github.wez.wezterm", "co.zeit.hyper", "io.alacritty"
    ]
    private static let claudeApp = "com.anthropic.claudefordesktop"

    /// Brings the session's own window to the front; nil when there is none to bring.
    static func bringForward(project: String, cwd: String?, entrypoint: String?) -> Outcome? {
        let folder = cwd.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
        let names = Set([project, folder].map { $0.lowercased() }.filter { $0.count >= 3 })
        guard !names.isEmpty else { return nil }
        let apps = hosts(entrypoint)
        if AXIsProcessTrusted() {
            // Exact first ("Assistant.swift — agent-player"), then a looser look ("agent-player (Workspace)").
            for exact in [true, false] {
                for app in apps {
                    for window in windows(of: app) where matches(title(window), names, exact: exact) {
                        AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
                        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                        activate(app)
                        return .raised(app: app.localizedName ?? "the app")
                    }
                }
            }
        }
        let kind = entrypoint?.lowercased() ?? ""
        if kind.contains("desktop"), let claude = apps.first(where: { $0.bundleIdentifier == claudeApp }) {
            activate(claude)
            return .raised(app: claude.localizedName ?? "Claude")
        }
        // An editor that is running but hasn't got this folder open: open it there.
        if kind.contains("vscode") || kind.isEmpty, let cwd, FileManager.default.fileExists(atPath: cwd),
           let editor = apps.first(where: isEditor), let url = editor.bundleURL {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            NSWorkspace.shared.open([URL(fileURLWithPath: cwd)], withApplicationAt: url, configuration: configuration)
            return .opened(app: editor.localizedName ?? "the editor")
        }
        return nil
    }

    /// The editor window (VS Code, Devin, Cursor) the session's folder is open in, not raised.
    static func editorWindow(project: String, cwd: String?) -> (NSRunningApplication, AXUIElement)? {
        let folder = cwd.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
        let names = Set([project, folder].map { $0.lowercased() }.filter { $0.count >= 3 })
        guard !names.isEmpty, AXIsProcessTrusted() else { return nil }
        for exact in [true, false] {
            for app in hosts("vscode") where isEditor(app) {
                for window in windows(of: app) where matches(title(window), names, exact: exact) { return (app, window) }
            }
        }
        return nil
    }

    static func raise(_ window: AXUIElement, of app: NSRunningApplication) {
        AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        activate(app)
    }

    /// Running apps that could hold the session, likeliest first. Never a browser: the
    /// dashboard tab has the project's name in its title too.
    private static func hosts(_ entrypoint: String?) -> [NSRunningApplication] {
        let own = Bundle.main.bundleIdentifier
        let apps = NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular && $0.bundleIdentifier != own
                && !browsers.contains($0.bundleIdentifier ?? "") && !Safety.blocked(bundleID: $0.bundleIdentifier ?? "")
        }
        let kind = entrypoint?.lowercased() ?? ""
        func rank(_ app: NSRunningApplication) -> Int {
            let id = app.bundleIdentifier ?? ""
            if kind.contains("desktop") { return id == claudeApp ? 0 : isEditor(app) ? 1 : 2 }
            if kind == "cli" || kind.hasPrefix("sdk") { return terminals.contains(id) ? 0 : isEditor(app) ? 1 : 2 }
            return isEditor(app) ? 0 : terminals.contains(id) ? 1 : 2
        }
        return apps.sorted { rank($0) < rank($1) }
    }

    /// VS Code and the editors built from it carry its product.json.
    private static func isEditor(_ app: NSRunningApplication) -> Bool {
        guard let url = app.bundleURL else { return false }
        return FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/Resources/app/product.json").path)
    }

    private static func windows(of app: NSRunningApplication) -> [AXUIElement] {
        let element = AXUIElementCreateApplication(app.processIdentifier)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXWindowsAttribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    private static func title(_ window: AXUIElement) -> String {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(window, kAXTitleAttribute as CFString, &value)
        return value as? String ?? ""
    }

    /// Editor titles are parts joined by dashes: "file — folder — app". Exact means one part is the name.
    nonisolated static func matches(_ title: String, _ names: Set<String>, exact: Bool) -> Bool {
        let lower = title.lowercased()
        guard !lower.isEmpty else { return false }
        if !exact { return names.contains { lower.contains($0) } }
        let parts = lower.components(separatedBy: CharacterSet(charactersIn: "—–"))
            .flatMap { $0.components(separatedBy: " - ") }
            .map { $0.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "●*")) }
            .map { $0.trimmingCharacters(in: .whitespaces) }
        return parts.contains { names.contains($0) }
    }

    /// Opening a running app through Launch Services brings it forward even when Vesper,
    /// a menu-bar app, isn't the active one.
    private static func activate(_ app: NSRunningApplication) {
        guard let url = app.bundleURL else {
            app.activate()
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        NSWorkspace.shared.openApplication(at: url, configuration: configuration)
    }
}
