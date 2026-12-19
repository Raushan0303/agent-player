import AppKit
import ApplicationServices
import ScreenCaptureKit

/// Vesper's hands on the Mac: read a window through Accessibility, press, type,
/// open apps. Every call refuses WhatsApp and Telegram by the app that owns the
/// target, not by what the request says.
@MainActor
final class MacTools {
    struct Failure: Error, CustomStringConvertible { let description: String }

    private var elements: [Int: AXUIElement] = [:]
    private var nextID = 1

    // MARK: Apps

    func runningApps() -> String {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let apps = NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular && !Safety.blocked(bundleID: $0.bundleIdentifier ?? "")
        }
        return apps.map { ($0.processIdentifier == front ? "* " : "  ") + ($0.localizedName ?? "?") + " (\($0.bundleIdentifier ?? "?"))" }
            .joined(separator: "\n")
    }

    nonisolated static let aliases: [String: String] = [
        "settings": "com.apple.systempreferences", "system settings": "com.apple.systempreferences",
        "system preferences": "com.apple.systempreferences", "preferences": "com.apple.systempreferences",
        "setting": "com.apple.systempreferences", "सेटिंग": "com.apple.systempreferences", "सेटिंग्स": "com.apple.systempreferences",
        "browser": "com.google.Chrome", "chrome": "com.google.Chrome", "finder": "com.apple.finder",
        "terminal": "com.apple.Terminal", "notes": "com.apple.Notes", "calendar": "com.apple.iCal",
        "mail": "com.apple.mail", "music": "com.apple.Music", "safari": "com.apple.Safari",
        "app store": "com.apple.AppStore", "activity monitor": "com.apple.ActivityMonitor",
    ]

    /// Every installed app, by lowercased display name.
    nonisolated static func installedApps() -> [String: URL] {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var found: [String: URL] = [:]
        for folder in ["/Applications", "/Applications/Utilities", "/System/Applications",
                       "/System/Applications/Utilities", home + "/Applications"] {
            for name in (try? fm.contentsOfDirectory(atPath: folder)) ?? [] where name.hasSuffix(".app") {
                let key = String(name.dropLast(4)).lowercased()
                if found[key] == nil { found[key] = URL(fileURLWithPath: folder + "/" + name) }
            }
        }
        return found
    }

    /// Installed apps, the most recently used first (Spotlight's last-used date).
    nonisolated static func recentApps(_ apps: [String: URL]) -> [URL] {
        func used(_ url: URL) -> Date {
            guard let item = MDItemCreateWithURL(nil, url as CFURL),
                  let date = MDItemCopyAttribute(item, kMDItemLastUsedDate) as? Date else { return .distantPast }
            return date
        }
        return apps.values.map { ($0, used($0)) }
            .sorted { $0.1 != $1.1 ? $0.1 > $1.1 : $0.0.lastPathComponent < $1.0.lastPathComponent }.map(\.0)
    }

    nonisolated static func resolve(_ name: String) -> URL? {
        let wanted = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacingOccurrences(of: ".app", with: "")
        if wanted.isEmpty { return nil }
        if let id = aliases[wanted] ?? (wanted.contains(".") && !wanted.contains(" ") ? name : nil),
           let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) { return url }
        let apps = installedApps()
        if let exact = apps[wanted] { return exact }
        let near = apps.filter { $0.key.hasPrefix(wanted) || $0.key.contains(wanted) }
        return near.count == 1 ? near.first?.value : near.min { $0.key.count < $1.key.count }?.value
    }

    nonisolated static func bundleID(of url: URL) -> String { Bundle(url: url)?.bundleIdentifier ?? "" }

    func openApp(_ name: String) async throws -> String {
        guard let url = Self.resolve(name) else { throw Failure(description: "No app named \(name) is installed.") }
        guard !Safety.blocked(bundleID: Self.bundleID(of: url)) else { throw Failure(description: Safety.refusal) }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        _ = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
        return "Opened \(url.deletingPathExtension().lastPathComponent)."
    }

    func openURL(_ text: String) async throws -> String {
        let url = try link(text)
        guard NSWorkspace.shared.open(url) else { throw Failure(description: "macOS could not open that link.") }
        return "Opened."
    }

    /// "Chrome me YouTube khol": the link in that app, not whichever browser is the default.
    func openURL(_ text: String, in appName: String) async throws -> String {
        let url = try link(text)
        guard let app = Self.resolve(appName) else { return try await openURL(text) }
        guard !Safety.blocked(bundleID: Self.bundleID(of: app)) else { throw Failure(description: Safety.refusal) }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        _ = try await NSWorkspace.shared.open([url], withApplicationAt: app, configuration: configuration)
        return "Opened in \(app.deletingPathExtension().lastPathComponent)."
    }

    private func link(_ text: String) throws -> URL {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespaces)), let scheme = url.scheme?.lowercased() else {
            throw Failure(description: "Not a link: \(text)")
        }
        let settings = scheme == "x-apple.systempreferences"
        guard settings || Safety.allows(url) || scheme == "mailto" || scheme == "file" else {
            throw Failure(description: scheme == "http" || scheme == "https" ? Safety.refusal : "Vesper opens web, file, mail and System Settings links only.")
        }
        if scheme == "file", Guard.mentionsBlockedApp(url.path) { throw Failure(description: Safety.refusal) }
        return url
    }

    // MARK: Reading a window

    private static let actionable: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTextField",
        "AXTextArea", "AXSearchField", "AXSecureTextField", "AXSlider", "AXRow", "AXCell", "AXTab",
        "AXLink", "AXSwitch", "AXComboBox", "AXMenuItem", "AXDisclosureTriangle", "AXIncrementor",
        "AXSegmentedControl", "AXMenuBarItem", "AXColorWell", "AXDateField", "AXToggle"
    ]

    private func app(named name: String?) throws -> NSRunningApplication {
        let workspace = NSWorkspace.shared
        let app: NSRunningApplication?
        if let name, !name.isEmpty {
            let wanted = name.lowercased()
            let regular = workspace.runningApplications.filter { $0.activationPolicy == .regular }
            app = regular.first { $0.localizedName?.lowercased() == wanted }
                ?? regular.first { ($0.localizedName?.lowercased().contains(wanted) ?? false) || $0.bundleIdentifier?.lowercased() == wanted }
            if app == nil { throw Failure(description: "\(name) is not running. Open it first.") }
        } else {
            app = workspace.frontmostApplication
        }
        guard let app else { throw Failure(description: "No app is in front.") }
        guard !Safety.blocked(bundleID: app.bundleIdentifier ?? "") else { throw Failure(description: Safety.refusal) }
        return app
    }

    /// The focused window of an app as an indented outline. Numbers in [brackets]
    /// are handles for press, set_value and focus until the next read.
    func tree(app name: String?, query: String?, limit: Int = 320) throws -> String {
        let app = try app(named: name)
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 1.5)
        elements = [:]
        nextID = 1
        // The window, never the menu bar: its Recent Items can list (and launch) anything.
        var start: AXUIElement = root
        if let window = attribute(root, kAXFocusedWindowAttribute) {
            start = window as! AXUIElement
        } else if let window = attribute(root, kAXMainWindowAttribute) {
            start = window as! AXUIElement
        } else if let window = (attribute(root, kAXWindowsAttribute) as? [AXUIElement])?.first {
            start = window
        }
        guard AXIsProcessTrusted() else { throw Failure(description: "Vesper doesn't have Accessibility permission.") }
        var lines = ["App: \(app.localizedName ?? "?") (\(app.bundleIdentifier ?? "?"))"]
        let needle = query?.lowercased().trimmingCharacters(in: .whitespaces)
        var visited = 0
        walk(start, depth: 0, lines: &lines, visited: &visited, limit: limit, needle: needle?.isEmpty == true ? nil : needle, inside: false)
        if lines.count >= limit { lines.append("… (cut; pass query to narrow it)") }
        // An open menu or sheet lives outside the window in some apps.
        var menu: CFTypeRef?
        if AXUIElementCopyAttributeValue(root, "AXFocusedUIElement" as CFString, &menu) == .success, let menu {
            let focused = menu as! AXUIElement
            if let role = string(focused, kAXRoleAttribute), role == "AXMenu" || role == "AXMenuItem" {
                lines.append("Open menu:")
                walk(focused, depth: 1, lines: &lines, visited: &visited, limit: limit + 80, needle: nil, inside: false)
            }
        }
        return lines.joined(separator: "\n")
    }

    private static let textRoles: Set<String> = ["AXStaticText", "AXImage", "AXHeading"]
    private static let foldable: Set<String> = ["AXRow", "AXCell", "AXButton", "AXMenuButton", "AXRadioButton", "AXCheckBox",
                                                "AXLink", "AXTab", "AXMenuItem", "AXPopUpButton", "AXDisclosureTriangle"]

    /// A row or button often has no name of its own: its text is a child. That text
    /// becomes its name, so one line says `[12] row "Battery"`.
    private func innerText(_ element: AXUIElement, depth: Int = 0) -> [String] {
        guard depth < 3 else { return [] }
        var found: [String] = []
        for child in children(element) {
            let role = string(child, kAXRoleAttribute) ?? ""
            if Self.textRoles.contains(role) || role == "AXCell" || role == "AXGroup" {
                if Self.textRoles.contains(role) {
                    for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
                        if let text = clip(attribute(child, name)) { found.append(text); break }
                    }
                }
                found += innerText(child, depth: depth + 1)
            }
            if found.count >= 2 { break }
        }
        return Array(found.prefix(2))
    }

    private func children(_ element: AXUIElement) -> [AXUIElement] {
        attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
    }

    private func attribute(_ element: AXUIElement, _ name: String) -> Any? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }

    private func walk(_ element: AXUIElement, depth: Int, lines: inout [String], visited: inout Int, limit: Int, needle: String?, inside: Bool) {
        guard lines.count < limit, visited < 4000, depth < 30 else { return }
        visited += 1
        if string(element, kAXRoleAttribute) == "AXMenuBar" { return }
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                     kAXValueAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute,
                     "AXPlaceholderValue", kAXHelpAttribute, kAXChildrenAttribute] as [CFString]
        var values: CFArray?
        let batched = AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &values) == .success
        let list = (values as? [Any]) ?? []
        func at(_ i: Int) -> Any? {
            // Elements hosted in another process (System Settings panes) refuse the
            // batched read; ask for each attribute on its own.
            guard batched, i < list.count else { return attribute(element, names[i] as String) }
            let v = list[i]
            if CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() {
                // AXValue error markers mean the attribute is missing.
                return AXValueGetType(v as! AXValue) == .axError ? nil : v
            }
            return v
        }
        let role = at(0) as? String ?? ""
        let subrole = at(1) as? String
        let title = clip(at(2))
        let detail = clip(at(3))
        let value = clip(at(4))
        let enabled = at(5) as? Bool ?? true
        let focused = at(6) as? Bool ?? false
        let selected = at(7) as? Bool ?? false
        let placeholder = clip(at(8))
        let help = clip(at(9))
        var children = at(10) as? [AXUIElement] ?? []
        if children.isEmpty { children = self.children(element) }

        var text = [title, detail, placeholder].compactMap { $0 }.joined(separator: " · ")
        let isAction = Self.actionable.contains(role)
        let isText = role == "AXStaticText" || role == "AXHeading" || role == "AXImage" && !text.isEmpty
        // Inside a named row: its cell and its text are already on the row's line.
        if inside && (isText || role == "AXCell") {
            for child in children where lines.count < limit {
                walk(child, depth: depth, lines: &lines, visited: &visited, limit: limit, needle: needle, inside: true)
            }
            return
        }
        var folds = false
        if isAction, text.isEmpty, Self.foldable.contains(role) {
            text = innerText(element).joined(separator: " · ")
            folds = !text.isEmpty
        }
        let editable = ["AXTextField", "AXTextArea", "AXSearchField", "AXSecureTextField", "AXComboBox"].contains(role)
        var shown = false
        if isAction || isText || (!text.isEmpty && role != "AXGroup") || role == "AXWindow" || role == "AXSheet" || role == "AXMenu" {
            var line = String(repeating: "  ", count: min(depth, 12))
            var kind = (subrole == "AXSwitch" ? "switch" : role.replacingOccurrences(of: "AX", with: "")).lowercased()
            if text.isEmpty, let subrole, subrole.hasSuffix("Button"), subrole != "AXSwitch" {
                kind = subrole.dropFirst(2).replacingOccurrences(of: "Button", with: " button").lowercased()
            }
            let haystack = [kind, text, value ?? "", help ?? ""].joined(separator: " ").lowercased()
            // WhatsApp and Telegram are left out entirely: no line, no handle to press.
            let hidden = Guard.mentionsBlockedApp(haystack)
            if !hidden, needle == nil || haystack.contains(needle!) {
                if isAction {
                    let id = nextID
                    nextID += 1
                    elements[id] = element
                    line += "[\(id)] "
                }
                line += kind
                if !text.isEmpty { line += " \"\(text)\"" }
                if let value, value != title { line += " = \(value)" }
                if role == "AXStaticText", text.isEmpty, let value { line = String(line.dropLast(value.count + 3)) + " \"\(value)\"" }
                if !enabled { line += " (disabled)" }
                if focused && editable { line += " (focused)" }
                if selected { line += " (selected)" }
                lines.append(line)
                shown = true
            }
        }
        for child in children {
            guard lines.count < limit else { return }
            walk(child, depth: depth + (shown ? 1 : 0), lines: &lines, visited: &visited, limit: limit, needle: needle,
                 inside: folds || (inside && !isAction))
        }
    }

    private func clip(_ value: Any?) -> String? {
        let text: String
        switch value {
        case let string as String: text = string
        case let number as NSNumber: text = number.stringValue
        case let url as URL: text = url.absoluteString
        default: return nil
        }
        let trimmed = text.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return nil }
        return trimmed.count > 90 ? String(trimmed.prefix(90)) + "…" : trimmed
    }

    private func string(_ element: AXUIElement, _ name: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value as? String
    }

    private func element(_ id: Int) throws -> AXUIElement {
        guard let element = elements[id] else { throw Failure(description: "No element [\(id)]. Read the window again.") }
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        if let app = NSRunningApplication(processIdentifier: pid), Safety.blocked(bundleID: app.bundleIdentifier ?? "") {
            throw Failure(description: Safety.refusal)
        }
        return element
    }

    private func frame(_ element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?, size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size else { return nil }
        var point = CGPoint.zero, extent = CGSize.zero
        AXValueGetValue(position as! AXValue, .cgPoint, &point)
        AXValueGetValue(size as! AXValue, .cgSize, &extent)
        return CGRect(origin: point, size: extent)
    }

    /// Debugging aid: every element's role and child count, groups included.
    func raw(app name: String?) throws -> String {
        let app = try app(named: name)
        let root = AXUIElementCreateApplication(app.processIdentifier)
        guard let window = attribute(root, kAXFocusedWindowAttribute) ?? attribute(root, kAXMainWindowAttribute) ?? (attribute(root, kAXWindowsAttribute) as? [AXUIElement])?.first else { return "no window" }
        var out: [String] = []
        func go(_ e: AXUIElement, _ d: Int) {
            guard out.count < 400, d < 25 else { return }
            let kids = children(e)
            var names: CFArray?
            AXUIElementCopyAttributeNames(e, &names)
            let hasNav = ((names as? [String]) ?? []).contains("AXChildrenInNavigationOrder")
            out.append(String(repeating: " ", count: d) + (string(e, kAXRoleAttribute) ?? "?") + " kids=\(kids.count)" + (hasNav ? " nav" : "")
                       + (clip(attribute(e, kAXTitleAttribute)).map { " t=\($0)" } ?? "") + (clip(attribute(e, kAXDescriptionAttribute)).map { " d=\($0)" } ?? ""))
            for k in kids { go(k, d + 1) }
        }
        go(window as! AXUIElement, 0)
        return out.joined(separator: "\n")
    }

    // MARK: Acting

    func press(_ id: Int) async throws -> String {
        let target = try element(id)
        let labels = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].compactMap { clip(attribute(target, $0)) }
        if Guard.mentionsBlockedApp((labels + innerText(target)).joined(separator: " ")) { throw Failure(description: Safety.refusal) }
        var actions: CFArray?
        AXUIElementCopyActionNames(target, &actions)
        let names = (actions as? [String]) ?? []
        for action in ["AXPress", "AXPick", "AXConfirm", "AXOpen"] where names.contains(action) {
            if AXUIElementPerformAction(target, action as CFString) == .success {
                try await Task.sleep(for: .milliseconds(350))
                return "Pressed [\(id)]."
            }
        }
        // Rows in sidebars and tables select rather than press.
        if AXUIElementSetAttributeValue(target, kAXSelectedAttribute as CFString, kCFBooleanTrue) == .success {
            try await Task.sleep(for: .milliseconds(350))
            return "Selected [\(id)]."
        }
        guard let frame = frame(target) else { throw Failure(description: "[\(id)] can't be pressed.") }
        return try await click(x: frame.midX, y: frame.midY, count: 1, right: false)
    }

    func setValue(_ id: Int, _ text: String) async throws -> String {
        let target = try element(id)
        AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        let value: CFTypeRef = Double(text).map { $0 as NSNumber } ?? text as NSString
        let status = AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, value)
        guard status == .success else { throw Failure(description: "[\(id)] did not accept a value (\(status.rawValue)). Focus it and type instead.") }
        try await Task.sleep(for: .milliseconds(200))
        return "Set [\(id)]."
    }

    func focus(_ id: Int) throws -> String {
        let target = try element(id)
        guard AXUIElementSetAttributeValue(target, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success else {
            throw Failure(description: "[\(id)] can't take focus.")
        }
        return "Focused [\(id)]."
    }

    /// Apps where Enter in any field sends a message or a mail.
    nonisolated static let sendingApps: Set<String> = [
        "com.apple.MobileSMS", "com.apple.mail", "com.tinyspeck.slackmacgap", "com.hnc.Discord", "com.microsoft.teams2",
        "com.microsoft.teams", "com.microsoft.Outlook", "us.zoom.xos", "com.facebook.archon", "com.apple.FaceTime"
    ]

    /// The focused field is one line (a search box, the address bar): Enter searches there. A message
    /// box is a multi-line text area, so Enter is never pressed in one, nor in a messaging app.
    func focusedFieldTakesSearch() -> Bool {
        guard !frontIsBlocked(), let front = NSWorkspace.shared.frontmostApplication,
              !Self.sendingApps.contains(front.bundleIdentifier ?? "") else { return false }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        guard let value = attribute(app, kAXFocusedUIElementAttribute) else { return false }
        let field = value as! AXUIElement
        let role = string(field, kAXRoleAttribute) ?? ""
        let subrole = string(field, kAXSubroleAttribute) ?? ""
        return role == "AXTextField" || role == "AXComboBox" || subrole == "AXSearchField"
    }

    private func frontIsBlocked() -> Bool {
        Safety.blocked(bundleID: NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "")
    }

    private func owner(at point: CGPoint) -> String? {
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
              let hit else { return nil }
        var pid: pid_t = 0
        AXUIElementGetPid(hit, &pid)
        return NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
    }

    /// Apps whose clicks are fine whatever is in front: the Dock and the menu bar.
    private static let shared: Set<String> = ["com.apple.dock", "com.apple.systemuiserver", "com.apple.controlcenter",
                                              "com.apple.Spotlight", "com.apple.notificationcenterui"]

    func click(x: Double, y: Double, count: Int, right: Bool) async throws -> String {
        let point = CGPoint(x: x, y: y)
        let owner = owner(at: point)
        if let owner, Safety.blocked(bundleID: owner) { throw Failure(description: Safety.refusal) }
        // A click by position must not land in some other window that happens to be there.
        let front = NSWorkspace.shared.frontmostApplication
        if let owner, owner != front?.bundleIdentifier, !Self.shared.contains(owner) {
            let name = NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == owner }?.localizedName ?? owner
            throw Failure(description: "That point is on \(name), not on \(front?.localizedName ?? "the app in front"). Nothing was clicked. Bring the right window forward, or use read_window and press.")
        }
        let down: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let up: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let button: CGMouseButton = right ? .right : .left
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
        for click in 1...max(1, min(count, 3)) {
            for type in [down, up] {
                let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
                event?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
                event?.post(tap: .cghidEventTap)
            }
        }
        try await Task.sleep(for: .milliseconds(300))
        return "Clicked at \(Int(x)),\(Int(y))."
    }

    /// Shifted characters on a US layout, typed as Shift plus the base key.
    nonisolated static let shifted: [Character: String] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
        "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`"
    ]

    /// A key press for a plain character, so apps that ignore synthetic text
    /// (Calculator, terminals, games) still get it.
    nonisolated static func keystroke(_ character: Character) -> (CGKeyCode, CGEventFlags)? {
        if character == " " { return (49, []) }
        if character == "\n" { return (36, []) }
        if character == "\t" { return (48, []) }
        if let base = shifted[character], let code = keyCodes[base] { return (code, .maskShift) }
        let lower = Character(character.lowercased())
        guard let code = keyCodes[String(lower)], String(lower).count == 1 else { return nil }
        return (code, character.isUppercase ? .maskShift : [])
    }

    func type(_ text: String) async throws -> String {
        guard !frontIsBlocked() else { throw Failure(description: Safety.refusal) }
        // Short, plain text goes in as real key presses; prose and other scripts as text.
        if text.count <= 80, text.allSatisfy({ Self.keystroke($0) != nil }) {
            for character in text {
                guard let (code, flags) = Self.keystroke(character) else { continue }
                for down in [true, false] {
                    let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
                    event?.flags = flags
                    event?.post(tap: .cghidEventTap)
                }
                try await Task.sleep(for: .milliseconds(8))
            }
            return "Typed \(text.count) characters."
        }
        let units = Array(text.utf16)
        var index = 0
        while index < units.count {
            let chunk = Array(units[index..<min(index + 16, units.count)])
            for down in [true, false] {
                let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
                event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
                event?.post(tap: .cghidEventTap)
            }
            index += 16
            try await Task.sleep(for: .milliseconds(12))
        }
        return "Typed \(text.count) characters."
    }

    nonisolated static let keyCodes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
        "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
        "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
        "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "`": 50, "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96,
        "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
    ]

    nonisolated static func parse(_ combo: String) -> (CGKeyCode, CGEventFlags)? {
        var flags: CGEventFlags = []
        var key: CGKeyCode?
        for part in combo.lowercased().split(separator: "+").map({ $0.trimmingCharacters(in: .whitespaces) }) {
            switch part {
            case "cmd", "command", "⌘": flags.insert(.maskCommand)
            case "shift", "⇧": flags.insert(.maskShift)
            case "opt", "option", "alt", "⌥": flags.insert(.maskAlternate)
            case "ctrl", "control", "⌃": flags.insert(.maskControl)
            case "fn": flags.insert(.maskSecondaryFn)
            default:
                guard key == nil, let code = keyCodes[part] else { return nil }
                key = code
            }
        }
        return key.map { ($0, flags) }
    }

    func key(_ combo: String) async throws -> String {
        guard !frontIsBlocked() else { throw Failure(description: Safety.refusal) }
        guard let (code, flags) = Self.parse(combo) else { throw Failure(description: "Unknown key \(combo).") }
        for down in [true, false] {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
        }
        try await Task.sleep(for: .milliseconds(250))
        return "Pressed \(combo)."
    }

    func scroll(dy: Int, x: Double?, y: Double?) async throws -> String {
        if let x, let y {
            if let owner = owner(at: CGPoint(x: x, y: y)), Safety.blocked(bundleID: owner) { throw Failure(description: Safety.refusal) }
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x, y: y), mouseButton: .left)?
                .post(tap: .cghidEventTap)
        } else if frontIsBlocked() { throw Failure(description: Safety.refusal) }
        CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32(-dy), wheel2: 0, wheel3: 0)?
            .post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(200))
        return "Scrolled."
    }

    // MARK: Seeing

    /// The main display without WhatsApp or Telegram windows, as PNG.
    func screenshot() async throws -> (png: Data, note: String) {
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            throw Failure(description: "Vesper doesn't have Screen Recording permission yet. Use read_window instead.")
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
            throw Failure(description: "No display.")
        }
        let hidden = content.applications.filter { Safety.blocked(bundleID: $0.bundleIdentifier) }
        let filter = SCContentFilter(display: display, excludingApplications: hidden, exceptingWindows: [])
        let configuration = SCStreamConfiguration()
        // display.width is in points, so at scale 1 an image pixel is a click point.
        let scale = min(1.0, 1568.0 / Double(max(display.width, display.height)))
        configuration.width = Int(Double(display.width) * scale)
        configuration.height = Int(Double(display.height) * scale)
        configuration.showsCursor = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw Failure(description: "Could not encode the screenshot.")
        }
        let note = scale == 1 ? "Image pixels are screen points."
            : "Divide image coordinates by \(String(format: "%.3f", scale)) to get screen points."
        return (png, note)
    }

    /// A screenshot to keep or hand to a session: full resolution, saved in ~/Pictures/Vesper.
    /// WhatsApp and Telegram never appear in it, nor Vesper's floating orb and cards (its Core
    /// window is an ordinary window and stays). Returns the file's path.
    func saveScreenshot(window: Bool) async throws -> String {
        guard CGPreflightScreenCaptureAccess() else {
            CGRequestScreenCaptureAccess()
            throw Failure(description: "Vesper doesn't have Screen Recording permission yet.")
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let own = Bundle.main.bundleIdentifier ?? "in.vesper.mac"
        let filter: SCContentFilter
        let size: CGSize
        if window {
            guard let front = NSWorkspace.shared.frontmostApplication, !Safety.blocked(bundleID: front.bundleIdentifier ?? "") else {
                throw Failure(description: "That window can't be captured.")
            }
            // Front to back: the first ordinary window of the front app is the one in front.
            let order = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? [])
                .filter { ($0[kCGWindowOwnerPID as String] as? Int32) == front.processIdentifier && ($0[kCGWindowLayer as String] as? Int) == 0 }
                .compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value }
            guard let target = order.lazy.compactMap({ id in content.windows.first { $0.windowID == id && $0.frame.width > 80 && $0.frame.height > 60 } }).first else {
                throw Failure(description: "No front window to capture.")
            }
            filter = SCContentFilter(desktopIndependentWindow: target)
            size = target.frame.size
        } else {
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                throw Failure(description: "No display.")
            }
            let hidden = content.windows.filter { window in
                let bundle = window.owningApplication?.bundleIdentifier ?? ""
                return Safety.blocked(bundleID: bundle) || (bundle == own && window.windowLayer != 0)
            }
            filter = SCContentFilter(display: display, excludingWindows: hidden)
            size = CGSize(width: display.width, height: display.height)
        }
        let configuration = SCStreamConfiguration()
        let scale = CGFloat(filter.pointPixelScale)
        configuration.width = Int(size.width * scale)
        configuration.height = Int(size.height * scale)
        configuration.showsCursor = false
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw Failure(description: "Could not encode the screenshot.")
        }
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Pictures/Vesper", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let stamp = DateFormatter()
        stamp.locale = Locale(identifier: "en_US_POSIX")
        stamp.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
        let file = folder.appendingPathComponent("Vesper \(stamp.string(from: Date())).png")
        try png.write(to: file, options: .atomic)
        return file.path
    }
}
