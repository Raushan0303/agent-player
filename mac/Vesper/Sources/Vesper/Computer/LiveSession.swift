import AppKit
import ApplicationServices

/// Talking to a Claude session where it runs, the way the user would: its window comes forward,
/// its tab is picked, the message is pasted in its own box and sent with Return; a permission it
/// waits on gets its own Yes button. One conversation the user can watch, never a second copy
/// running beside it. Only Claude's panel in an editor (VS Code, Devin, Cursor): Vesper finds the
/// box by its label, "Message input", and the button by its title, "Yes".
@MainActor
enum LiveSession {
    enum Outcome: Equatable {
        case done(app: String)
        /// Not open in an editor tab Vesper can find: the caller sends it another way.
        case notOpen
        /// The box already holds words the user typed and hasn't sent. Never overwritten.
        case draft(app: String)
        /// No permission prompt in that tab right now.
        case noPrompt(app: String)
        case failed(String)
    }

    // MARK: Sending

    /// Types `text` into the session's box and sends it. Mid-step, Claude queues it.
    static func send(_ text: String, to session: Session) async -> Outcome {
        if DryRun.on { Log.note("dry run: nothing typed into the session"); return .done(app: "a dry run") }
        guard let (app, window) = await open(session) else { return .notOpen }
        let name = app.localizedName ?? "the editor"
        guard let box = await find(in: window, timeout: 2.5, { box($0) }) else { return .notOpen }
        AXUIElementSetAttributeValue(box, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        try? await Task.sleep(for: .milliseconds(150))
        guard let empty = await isEmpty(box) else { return .failed("\(name)'s box didn't take keys") }
        guard empty else {
            Log.note("live send: \(name) box holds a draft, nothing typed")
            return .draft(app: name)
        }
        let saved = Clipboard.save()
        defer { Task { try? await Task.sleep(for: .seconds(1)); Clipboard.restore(saved) } }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        key(9, .maskCommand) // V
        let head = String(text.prefix(24))
        guard await until(1.5, { (string(box, kAXValueAttribute) ?? "").contains(head) }) else {
            return .failed("the words didn't go into \(name)'s box")
        }
        key(36) // Return
        guard await until(2.5, { !(string(box, kAXValueAttribute) ?? "").contains(head) }) else {
            return .failed("\(name) didn't take the message")
        }
        Log.note("live send: typed into \(name) and sent")
        return .done(app: name)
    }

    /// `Vesper --live-test <session id>`: brings the tab up, finds the box and checks it for a
    /// draft, and types nothing. Says what it found and how long each step took.
    static func dryRun(_ session: Session) async -> String {
        let start = Date()
        func ms() -> String { "\(Int(Date().timeIntervalSince(start) * 1000)) ms" }
        guard let (app, window) = await open(session) else { return "no editor tab for “\(session.title ?? "")” (\(ms()))" }
        var lines = ["tab up in \(app.localizedName ?? "?") at \(ms())"]
        guard let box = await find(in: window, timeout: 2.5, { box($0) }) else { return (lines + ["no box (\(ms()))"]).joined(separator: "\n") }
        lines.append("box found at \(ms())")
        AXUIElementSetAttributeValue(box, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        try? await Task.sleep(for: .milliseconds(150))
        let empty = await isEmpty(box)
        lines.append("box: \(empty.map { $0 ? "empty" : "holds a draft" } ?? "took no keys") at \(ms()); now “\((string(box, kAXValueAttribute) ?? "").prefix(40))”")
        lines.append("Yes button: \(find(in: window, { yes($0) }) == nil ? "none" : "present")")
        return lines.joined(separator: "\n")
    }

    /// An empty box shows its placeholder as its text, so the text can't tell. One typed character
    /// can: alone in the box, it was empty. Either way the character is taken back out. Nil when the
    /// key didn't arrive.
    private static func isEmpty(_ box: AXUIElement) async -> Bool? {
        let before = string(box, kAXValueAttribute) ?? ""
        key(7) // x
        guard await until(0.8, { (string(box, kAXValueAttribute) ?? "") != before }) else { return nil }
        let empty = (string(box, kAXValueAttribute) ?? "").count == 1
        key(51) // ⌫
        _ = await until(0.8, { (string(box, kAXValueAttribute) ?? "") == before || empty && (string(box, kAXValueAttribute) ?? "").count != 1 })
        return empty
    }

    // MARK: Allowing

    /// Presses Yes on the permission prompt the session waits on.
    static func allow(_ session: Session) async -> Outcome {
        if DryRun.on { Log.note("dry run: no permission allowed"); return .done(app: "a dry run") }
        guard let (app, window) = await open(session) else { return .notOpen }
        let name = app.localizedName ?? "the editor"
        guard let button = await find(in: window, timeout: 2.5, { yes($0) }) else { return .noPrompt(app: name) }
        guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else {
            return .failed("Yes didn't press in \(name)")
        }
        guard await until(2.5, { find(in: window, { yes($0) }) == nil }) else {
            return .failed("the prompt in \(name) is still there")
        }
        Log.note("live allow: pressed Yes in \(name)")
        return .done(app: name)
    }

    // MARK: Finding the tab

    /// The session's window in front with its tab picked, once the editor shows it.
    private static func open(_ session: Session) async -> (NSRunningApplication, AXUIElement)? {
        guard AXIsProcessTrusted(), let title = firstText(session.title),
              let (app, window) = SessionWindow.editorWindow(project: NeedCard(session: session).project, cwd: session.cwd)
        else { return nil }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        // Electron builds its accessibility tree only once asked.
        AXUIElementSetAttributeValue(element, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        SessionWindow.raise(window, of: app)
        guard await until(1.5, { NSWorkspace.shared.frontmostApplication == app }) else { return nil }
        guard let tab = await find(in: window, timeout: 1.5, shallow: true, { tab($0, title: title) }) else {
            Log.note("live: no tab for the session in \(app.localizedName ?? "the editor")")
            return nil
        }
        if (attribute(tab, kAXValueAttribute) as? NSNumber)?.boolValue != true {
            AXUIElementPerformAction(tab, kAXPressAction as CFString)
            try? await Task.sleep(for: .milliseconds(350))
        }
        return (app, window)
    }

    /// A tab's label is the session title, cut short with "…" when long.
    nonisolated static func tabMatches(_ label: String, title: String) -> Bool {
        let label = label.trimmingCharacters(in: .whitespaces)
        guard !label.isEmpty else { return false }
        if label == title { return true }
        guard label.hasSuffix("…") else { return false }
        let head = String(label.dropLast()).trimmingCharacters(in: .whitespaces)
        return head.count >= 8 && title.hasPrefix(head)
    }

    private static func tab(_ element: AXUIElement, title: String) -> Bool {
        guard string(element, kAXSubroleAttribute) == "AXTabButton" else { return false }
        return tabMatches(string(element, kAXDescriptionAttribute) ?? "", title: title)
            || tabMatches(string(element, kAXTitleAttribute) ?? "", title: title)
    }

    /// Claude's message box, inside the panel's web view (two web areas deep).
    private static func box(_ element: AXUIElement) -> Bool {
        string(element, kAXRoleAttribute) == "AXTextArea" && string(element, kAXDescriptionAttribute) == "Message input"
    }

    private static func yes(_ element: AXUIElement) -> Bool {
        string(element, kAXRoleAttribute) == "AXButton" && string(element, kAXTitleAttribute) == "Yes"
    }

    // MARK: Accessibility

    private static func find(in window: AXUIElement, timeout: Double, shallow: Bool = false,
                             _ test: (AXUIElement) -> Bool) async -> AXUIElement? {
        let end = Date().addingTimeInterval(timeout)
        repeat {
            if let found = find(in: window, shallow: shallow, test) { return found }
            try? await Task.sleep(for: .milliseconds(150))
        } while Date() < end
        return nil
    }

    /// Newest first: the box and a live prompt sit at the bottom of the panel, so the walk goes
    /// from the last child back and stops at the first match, never into old messages' buttons.
    /// `shallow` stays out of the panels' pages: the tabs are all in the editor's own.
    private static func find(in root: AXUIElement, shallow: Bool = false, _ test: (AXUIElement) -> Bool) -> AXUIElement? {
        var visited = 0
        func walk(_ element: AXUIElement, _ webs: Int) -> AXUIElement? {
            visited += 1
            guard visited < 40_000 else { return nil }
            let role = string(element, kAXRoleAttribute)
            let depth = webs + (role == "AXWebArea" ? 1 : 0)
            // Tabs live in the editor's own page; the box and the prompt in the panel's page.
            if test(element), role == "AXRadioButton" || depth >= 2 { return element }
            if shallow && depth >= 2 { return nil }
            for child in (attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []).reversed() {
                if let found = walk(child, depth) { return found }
            }
            return nil
        }
        return walk(root, 0)
    }

    private static func until(_ seconds: Double, _ check: () -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        repeat {
            if check() { return true }
            try? await Task.sleep(for: .milliseconds(100))
        } while Date() < end
        return check()
    }

    private static func attribute(_ element: AXUIElement, _ name: String) -> Any? {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func string(_ element: AXUIElement, _ name: String) -> String? {
        attribute(element, name) as? String
    }

    private static func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
        let source = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
        }
    }
}

/// What was on the clipboard before Vesper pasted, put back after.
@MainActor
enum Clipboard {
    typealias Saved = [[NSPasteboard.PasteboardType: Data]]

    static func save() -> Saved {
        (NSPasteboard.general.pasteboardItems ?? []).map { item in
            Dictionary(uniqueKeysWithValues: item.types.compactMap { type in item.data(forType: type).map { (type, $0) } })
        }
    }

    static func restore(_ saved: Saved) {
        NSPasteboard.general.clearContents()
        guard !saved.isEmpty else { return }
        NSPasteboard.general.writeObjects(saved.map { entries in
            let item = NSPasteboardItem()
            for (type, data) in entries { item.setData(data, forType: type) }
            return item
        })
    }
}
