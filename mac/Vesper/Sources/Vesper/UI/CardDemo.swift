import AppKit
import ScreenCaptureKit

/// `Vesper --demo-card <folder>`: shows the real card panel (overview, then the pending
/// list from live sessions) and captures it, to check what is actually on screen.
enum CardDemo {
    @MainActor
    static func run(into folder: String) async -> Bool {
        guard let sessions = try? await API.sessions() else { return false }
        let state = OrbState()
        let overlay = Overlay(state: state)
        let needs = sessions.filter { $0.signal == .needsYou }.sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
            .prefix(5).map(NeedCard.init)
        guard let first = needs.first else { return false }
        state.card = VesperCard(mode: .overview, needs: [first])
        overlay.showCard()
        try? await Task.sleep(for: .seconds(1))
        guard await capture(overlay, "overview", folder) else { return false }
        state.card = VesperCard(mode: .queue, needs: Array(needs))
        overlay.showCard()
        try? await Task.sleep(for: .seconds(1))
        return await capture(overlay, "queue", folder)
    }

    @MainActor
    private static func capture(_ overlay: Overlay, _ name: String, _ folder: String) async -> Bool {
        let window = overlay.cardWindow
        print("\(name): visible=\(window.isVisible) alpha=\(window.alphaValue) frame=\(window.frame)")
        guard let content = try? await SCShareableContent.currentProcess,
              let match = content.windows.first(where: { $0.windowID == CGWindowID(window.windowNumber) }) else {
            print("no capturable window"); return false
        }
        let config = SCStreamConfiguration()
        config.width = Int(match.frame.width * 2)
        config.height = Int(match.frame.height * 2)
        guard let image = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: match),
                                                                      configuration: config),
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { return false }
        return (try? data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("demo-\(name).png"))) != nil
    }

    /// `Vesper --demo-ui <folder>`: the status capsule, a notice and the cards, as they
    /// look on screen over whatever is behind them (Liquid Glass can't be drawn offscreen).
    @MainActor
    static func ui(into folder: String) async -> Bool {
        let state = OrbState()
        let overlay = Overlay(state: state)
        var shots: [(String, NSWindow)] = []
        overlay.present()
        for (name, phase) in [("listening", Phase.listening), ("working", .working)] {
            state.phase = phase
            try? await Task.sleep(for: .seconds(1.2))
            shots.append((name, overlay.captionWindow))
            guard await screen(overlay.captionWindow, name, folder) else { return false }
        }
        // Their words under the orb: still coming, then taken.
        state.phase = .listening
        state.hear("video studio mein kya pending hai aur reels wala", done: false)
        try? await Task.sleep(for: .seconds(1.2))
        guard await screen(overlay.captionWindow, "heard-live", folder) else { return false }
        state.phase = .thinking
        state.hear("video studio mein kya pending hai aur reels wala pehle dikhao", done: true)
        try? await Task.sleep(for: .seconds(1.2))
        guard await screen(overlay.captionWindow, "heard-done", folder) else { return false }
        state.did = "Searched “science notes pdf” · google.com"
        try? await Task.sleep(for: .seconds(1.2))
        guard await screen(overlay.captionWindow, "heard-did", folder) else { return false }
        state.clearCaptions()
        state.phase = .idle
        state.hint = "WhatsApp aur Telegram main nahi kholta, wo aapko khud karna hoga."
        try? await Task.sleep(for: .seconds(1.2))
        guard await screen(overlay.captionWindow, "notice", folder) else { return false }
        state.hint = ""
        if let sessions = try? await API.sessions() {
            let needs = sessions.filter { $0.signal == .needsYou }.sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }
                .prefix(4).map(NeedCard.init)
            let pick = needs.first { $0.project == "doubt-platform" } ?? needs.first
            if let pick {
                state.card = VesperCard(mode: .overview, needs: [pick])
                overlay.showCard()
                try? await Task.sleep(for: .seconds(1.2))
                _ = await screen(overlay.cardWindow, "card", folder)
                state.card = VesperCard(mode: .queue, needs: Array(needs))
                overlay.showCard()
                try? await Task.sleep(for: .seconds(1.2))
                _ = await screen(overlay.cardWindow, "queue", folder)
            }
        }
        overlay.hideCard()
        overlay.hide()
        return true
    }

    /// `Vesper --demo-stage <folder>`: the stage over the real desktop, first every agent, then one
    /// agent that already has a verdict (its diagram included), captured as it looks on screen.
    @MainActor
    static func stage(into folder: String) async -> Bool {
        let stage = StageController()
        stage.pinned = true // above the user's apps, without taking their keyboard focus
        stage.onAction = { if case .close = $0 { stage.close() } }
        stage.show()
        try? await Task.sleep(for: .seconds(2.5))
        guard let window = NSApp.windows.first(where: { $0 is StageWindow }) else { print("no stage window"); return false }
        func report(_ name: String) {
            print("\(name): visible=\(window.isVisible) onScreen=\(window.occlusionState.contains(.visible)) alpha=\(window.alphaValue) "
                  + "level=\(window.level.rawValue) frame=\(window.frame) screen=\(window.screen?.frame ?? .zero)")
        }
        report("all")
        guard await screen(window, "stage-all", folder) else { return false }
        let mesh = "4a8f948f-b2d3-4b3a-a703-bf0cfcf6ae03"
        let pick = stage.model.tiles.first { $0.sid == mesh } ?? stage.model.tiles.first { $0.verdict?.state == "ready" }
            ?? stage.model.tiles.first
        guard let pick else { print("no tiles"); return false }
        stage.focus(pick.id)
        try? await Task.sleep(for: .seconds(5))
        report("focus")
        guard await screen(window, "stage-focus", folder) else { return false }
        stage.close()
        try? await Task.sleep(for: .milliseconds(500))
        return true
    }

    /// The screen under a window, glass and all.
    @MainActor
    private static func screen(_ window: NSWindow, _ name: String, _ folder: String) async -> Bool {
        guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let screen = window.screen ?? NSScreen.main,
              let number = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
              let display = content.displays.first(where: { $0.displayID == number }) else { print("no display"); return false }
        let config = SCStreamConfiguration()
        let frame = window.frame
        // Screen coordinates flip: AppKit's origin is bottom-left, the capture's top-left.
        config.sourceRect = CGRect(x: frame.minX - screen.frame.minX, y: screen.frame.maxY - frame.maxY,
                                   width: frame.width, height: frame.height)
        config.width = Int(frame.width * 2)
        config.height = Int(frame.height * 2)
        guard let image = try? await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(display: display, excludingWindows: []),
                                                                      configuration: config),
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { print("capture failed"); return false }
        return (try? data.write(to: URL(fileURLWithPath: folder).appendingPathComponent("ui-\(name).png"))) != nil
    }
}
