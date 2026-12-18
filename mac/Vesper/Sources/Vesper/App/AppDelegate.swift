import AppKit
import AVFoundation
import ServiceManagement

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let assistant = Assistant()
    private var statusItem: NSStatusItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        assistant.overlay.menu = { [weak self] in self?.makeMenu() ?? NSMenu() }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        // The orb's dotted globe, as a template so it follows the menu bar's light or dark.
        let mark = OrbGlyph.image(side: 18, template: true)
        mark.accessibilityDescription = "Vesper"
        item.button?.image = mark
        let menu = NSMenu(title: "Vesper")
        menu.delegate = self
        item.menu = menu
        statusItem = item
        LoginItem.enableOnFirstLaunch()
        assistant.start()
    }

    func applicationDidChangeScreenParameters(_ notification: Notification) {
        assistant.overlay.layout()
    }

    func applicationWillTerminate(_ notification: Notification) {
        assistant.shutdown()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        for item in makeMenu().items {
            item.menu?.removeItem(item)
            menu.addItem(item)
        }
    }

    private func makeMenu() -> NSMenu {
        let menu = NSMenu(title: "Vesper")
        let status = assistant.state.connected ? "Agent Player connected" : "Reconnecting to Agent Player…"
        menu.addItem(withTitle: status, action: nil, keyEquivalent: "")
        menu.addItem(withTitle: assistant.wakeEnabled ? "Say “Vesper” to talk" : "Wake word is off",
                     action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        func item(_ title: String, _ action: Selector, checked: Bool = false) {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: "")
            item.target = self
            item.state = checked ? .on : .off
        }
        item("Open Stage (every agent)", #selector(openStage))
        item("Open Dashboard", #selector(dashboard))
        if assistant.state.phase == .idle {
            item("Talk now    ⌥ ⌥", #selector(toggle))
        } else {
            item("Stop", #selector(stop))
        }
        item("Wake on “Vesper”", #selector(wake), checked: assistant.wakeEnabled)
        item("Hold Fn to talk", #selector(fn), checked: assistant.fnEnabled)
        let brains = NSMenu(title: "Brain")
        brains.autoenablesItems = false
        let hasKey = Secrets.settings()["ANTHROPIC_API_KEY"] != nil
        for choice in Brain.Choice.allCases {
            let option = brains.addItem(withTitle: choice.title, action: #selector(selectBrain(_:)), keyEquivalent: "")
            option.target = self
            option.representedObject = choice.rawValue
            option.state = choice == assistant.activeBrain ? .on : .off
            option.isEnabled = choice == .max || hasKey
        }
        menu.addItem(withTitle: brains.title, action: nil, keyEquivalent: "").submenu = brains
        let voices = NSMenu(title: "Voice")
        for voice in Voice.allCases {
            let option = voices.addItem(withTitle: voice.name, action: #selector(selectVoice(_:)), keyEquivalent: "")
            option.target = self
            option.representedObject = voice.rawValue
            option.state = voice == assistant.voice ? .on : .off
        }
        menu.addItem(withTitle: voices.title, action: nil, keyEquivalent: "").submenu = voices
        item("Speak answers aloud", #selector(quiet), checked: !assistant.state.quiet)
        // macOS's own filter: Voice Isolation keeps the voice nearest the mic and drops the TV and
        // the room. Only the user can choose it; this opens the system picker.
        item("Mic off (M twice)", #selector(micOff), checked: assistant.micOff)
        item("Mic Mode (\(Microphone.modeName))…", #selector(micMode))
        item("Start at login", #selector(login), checked: LoginItem.enabled)
        menu.addItem(.separator())
        item("Quit Vesper", #selector(quit))
        return menu
    }

    @objc private func fn() { assistant.toggleFn() }

    @objc private func selectBrain(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, let choice = Brain.Choice(rawValue: id) else { return }
        assistant.selectBrain(choice)
    }

    @objc private func selectVoice(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, let voice = Voice(rawValue: id) else { return }
        assistant.voice = voice
        assistant.previewVoice()
    }

    @objc private func dashboard() { assistant.openDashboard() }
    @objc private func openStage() { assistant.openStage() }
    @objc private func toggle() { assistant.toggle() }
    @objc private func stop() { assistant.stop() }
    @objc private func wake() { assistant.toggleWake() }
    @objc private func quiet() { assistant.toggleQuiet() }
    @objc private func login() { LoginItem.set(!LoginItem.enabled) }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func micOff() { assistant.toggleMic() }
    @objc private func micMode() { AVCaptureDevice.showSystemUserInterface(.microphoneModes) }
}

@MainActor
enum LoginItem {
    static var enabled: Bool { SMAppService.mainApp.status == .enabled }

    /// Vesper should always be running, so it registers itself the first time it runs from an app bundle.
    static func enableOnFirstLaunch() {
        guard Bundle.main.bundleURL.pathExtension == "app",
              !UserDefaults.standard.bool(forKey: "loginItemConfigured") else { return }
        UserDefaults.standard.set(true, forKey: "loginItemConfigured")
        set(true)
    }

    static func set(_ on: Bool) {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            if on { SMAppService.openSystemSettingsLoginItems() }
        }
        if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
    }
}
