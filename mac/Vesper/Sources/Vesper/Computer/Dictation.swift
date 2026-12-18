import AppKit
import ApplicationServices
import Carbon

/// Fn held over a text field types the words there, like Wispr Flow: the Claude Code box, Devin's
/// prompt, a browser field. Anywhere else Fn stays a command. Saying Vesper's name first ("Vesper,
/// user-apis ka status bata") makes it a command even over a field.
///
/// The decisions here are pure so SelfTest covers them; `DictationAX` reads the focused field and
/// `Paste` puts the words in. The words are never logged, only how many characters went where.
enum Dictation {
    /// `defaults write in.vesper.mac dictation -bool NO` turns it off.
    static var enabled: Bool { UserDefaults.standard.object(forKey: "dictation") as? Bool ?? true }

    /// What the focused element and its app look like when Fn goes down.
    struct Focus: Equatable {
        var role: String?
        var subrole: String?
        var valueSettable = false
        var hasSelection = false
        var bundle: String?
        var appName: String?
        /// Hosts of every web area around the field, innermost first.
        var webHosts: [String] = []
        var secureInput = false
        var ownApp = false
    }

    /// A place that takes typing. Password fields never do.
    static func editable(role: String?, subrole: String?, valueSettable: Bool, hasSelection: Bool) -> Bool {
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return false }
        if let role, ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) { return true }
        if subrole == "AXSearchField" { return true }
        return valueSettable && hasSelection
    }

    /// Vesper never types into WhatsApp or Telegram, their web versions, a secure field or itself.
    static func blockedApp(bundle: String?, name: String?) -> Bool {
        if let bundle, Safety.blocked(bundleID: bundle) { return true }
        let name = (name ?? "").lowercased()
        return name.contains("whatsapp") || name.contains("telegram")
    }

    /// The app before the field is even read: cheap checks that rule dictation out.
    static func appAllows(_ focus: Focus) -> Bool {
        !focus.secureInput && !focus.ownApp && !blockedApp(bundle: focus.bundle, name: focus.appName)
    }

    static func allows(_ focus: Focus) -> Bool {
        appAllows(focus)
            && editable(role: focus.role, subrole: focus.subrole, valueSettable: focus.valueSettable,
                        hasSelection: focus.hasSelection)
            && !focus.webHosts.contains(where: Safety.blocked(host:))
    }

    /// Electron and Chromium build their accessibility tree only once asked. When the focus reads
    /// as nothing or as a bare container, asking once (per app) can reveal the field inside.
    static func worthAskingForTree(role: String?) -> Bool {
        guard let role else { return true }
        return ["AXWindow", "AXGroup", "AXWebArea", "AXScrollArea", "AXApplication", "AXUnknown"].contains(role)
    }

    enum Route: Equatable {
        /// Typed into the field.
        case type(String)
        /// Said to Vesper: the name opened the sentence.
        case command(String)
    }

    /// The name as the very first word ("Vesper, …") makes it a command. Only the first: "the
    /// Vesper app crashed" typed into Claude Code must stay text.
    static func route(_ words: String) -> Route {
        if let first = words.split(whereSeparator: { !$0.isLetter }).first, WakeWord.matches(String(first)) {
            return .command(WakeWord.removingInvocation(words))
        }
        return .type(words)
    }

    /// One space between what was there and the new words, unless the caret is at a line start,
    /// after a space or an opening bracket, or the words start with punctuation.
    static func spaced(_ text: String, after previous: Character?) -> String {
        guard let previous, let first = text.first else { return text }
        if previous.isWhitespace || previous.isNewline || "([{\"'“‘/".contains(previous) { return text }
        if first.isPunctuation || first.isWhitespace { return text }
        return " " + text
    }

    enum Outcome: Equatable {
        /// Paste into the field, which is still in front.
        case paste(String)
        /// The app in front changed while they spoke: the words go on the clipboard instead.
        case copy(String)
    }

    static func outcome(_ text: String, before: Character?, targetPID: pid_t, frontPID: pid_t?) -> Outcome {
        guard frontPID == targetPID else { return .copy(text) }
        return .paste(spaced(text, after: before))
    }
}

/// The field Fn was pressed over.
struct DictationTarget {
    let pid: pid_t
    /// The app's name, for "Typing into Code".
    let app: String
    let element: AXUIElement
}

/// Reading the focused field. Every element gets a short timeout, and a hung app ends the
/// search at once, so pressing Fn never stalls.
@MainActor
enum DictationAX {
    private static let timeout: Float = 0.15
    /// Apps already asked to build their accessibility tree.
    private static var asked: Set<pid_t> = []

    /// The field to type into, or nil when Fn is a command. `retry` is true when an app was
    /// just asked to build its tree: looking again a moment later may find the field.
    static func capture() -> (target: DictationTarget?, retry: Bool) {
        guard Dictation.enabled, AXIsProcessTrusted(), let front = NSWorkspace.shared.frontmostApplication else {
            return (nil, false)
        }
        let pid = front.processIdentifier
        var focus = Dictation.Focus(bundle: front.bundleIdentifier, appName: front.localizedName,
                                    secureInput: IsSecureEventInputEnabled(),
                                    ownApp: pid == ProcessInfo.processInfo.processIdentifier)
        guard Dictation.appAllows(focus) else { return (nil, false) }
        let app = fast(AXUIElementCreateApplication(pid))
        let first = focused(app)
        // A hung app answers nothing within the timeout: Fn is a command, at once.
        if first.error == .cannotComplete { return (nil, false) }
        var element = first.element
        var retry = false
        if Dictation.worthAskingForTree(role: element.flatMap { string($0, kAXRoleAttribute) }), !asked.contains(pid) {
            asked.insert(pid)
            AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            element = focused(app).element ?? element
            retry = true
        }
        guard let element else { return (nil, retry) }
        focus.role = string(element, kAXRoleAttribute)
        focus.subrole = string(element, kAXSubroleAttribute)
        var settable: DarwinBoolean = false
        focus.valueSettable = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success
            && settable.boolValue
        focus.hasSelection = value(element, kAXSelectedTextRangeAttribute) != nil
        guard Dictation.editable(role: focus.role, subrole: focus.subrole, valueSettable: focus.valueSettable,
                                 hasSelection: focus.hasSelection) else {
            return (nil, retry && Dictation.worthAskingForTree(role: focus.role))
        }
        focus.webHosts = webHosts(around: element)
        guard Dictation.allows(focus) else { return (nil, false) }
        return (DictationTarget(pid: pid, app: front.localizedName ?? "the app", element: element), false)
    }

    /// The character just before the caret, when the field says (best effort).
    static func characterBeforeCaret(in element: AXUIElement) -> Character? {
        guard let raw = value(element, kAXSelectedTextRangeAttribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let range = raw as! AXValue
        var selected = CFRange()
        guard AXValueGetType(range) == .cfRange, AXValueGetValue(range, .cfRange, &selected) else { return nil }
        guard selected.location > 0 else { return nil }
        var previous = CFRange(location: selected.location - 1, length: 1)
        if let parameter = AXValueCreate(.cfRange, &previous) {
            var out: CFTypeRef?
            if AXUIElementCopyParameterizedAttributeValue(element, kAXStringForRangeParameterizedAttribute as CFString,
                                                          parameter, &out) == .success,
               let text = out as? String, let last = text.last {
                return last
            }
        }
        // Fallback: the whole value, only when it's small.
        guard let text = value(element, kAXValueAttribute) as? String, text.utf16.count < 50_000,
              selected.location <= text.utf16.count else { return nil }
        let end = String.Index(utf16Offset: selected.location, in: text)
        return text[..<end].last
    }

    private static func fast(_ element: AXUIElement) -> AXUIElement {
        AXUIElementSetMessagingTimeout(element, timeout)
        return element
    }

    private static func focused(_ app: AXUIElement) -> (element: AXUIElement?, error: AXError) {
        var raw: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &raw)
        guard error == .success, let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return (nil, error) }
        return (fast(raw as! AXUIElement), error)
    }

    private static func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &raw) == .success else { return nil }
        return raw
    }

    private static func string(_ element: AXUIElement, _ name: String) -> String? {
        value(element, name) as? String
    }

    /// The hosts of the web pages the field sits in (WhatsApp Web, Telegram Web are refused).
    private static func webHosts(around element: AXUIElement) -> [String] {
        var hosts: [String] = []
        var node = element
        for _ in 0..<40 {
            if string(node, kAXRoleAttribute) == "AXWebArea",
               let raw = value(node, "AXURL"), let url = raw as? URL, let host = url.host {
                hosts.append(host)
            }
            var raw: CFTypeRef?
            let error = AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &raw)
            guard error == .success, let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { break }
            node = fast(raw as! AXUIElement)
        }
        return hosts
    }
}

/// Puts the words in the field the way a person would: ⌘V, then the clipboard goes back to what
/// it held. The words are marked transient and concealed so clipboard managers skip them.
@MainActor
enum Paste {
    private static let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
    private static let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")

    /// Types `text` into the app in front with ⌘V and restores the clipboard 0.6 s later,
    /// unless something new was copied meanwhile.
    static func type(_ text: String) {
        let board = NSPasteboard.general
        let saved: [[(NSPasteboard.PasteboardType, Data)]] = (board.pasteboardItems ?? []).map { item in
            item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
        }
        let ours = put(text, transient: true)
        pressCommandV()
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(600))
            let board = NSPasteboard.general
            guard board.changeCount == ours else { return }
            board.clearContents()
            let items = saved.filter { !$0.isEmpty }.map { pairs in
                let item = NSPasteboardItem()
                for (type, data) in pairs { item.setData(data, forType: type) }
                return item
            }
            if !items.isEmpty { board.writeObjects(items) }
        }
    }

    /// Leaves the words on the clipboard for the user to paste.
    static func copy(_ text: String) {
        _ = put(text, transient: false)
    }

    private static func put(_ text: String, transient marked: Bool) -> Int {
        let board = NSPasteboard.general
        board.clearContents()
        let item = NSPasteboardItem()
        item.setString(text, forType: .string)
        if marked {
            item.setData(Data(), forType: transient)
            item.setData(Data(), forType: concealed)
        }
        board.writeObjects([item])
        return board.changeCount
    }

    private static func pressCommandV() {
        let source = CGEventSource(stateID: .hidSystemState)
        let code = keyCode(typing: "v") ?? CGKeyCode(kVK_ANSI_V)
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
            event.flags = .maskCommand
            event.post(tap: .cghidEventTap)
        }
    }

    /// The key that types `character` with ⌘ held in the current layout (Dvorak puts V elsewhere;
    /// "Dvorak – QWERTY ⌘" switches back under ⌘). Non-Latin layouts fall back to the ANSI V key.
    private static func keyCode(typing character: Character) -> CGKeyCode? {
        let sources = [TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
                       TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()].compactMap { $0 }
        let command = UInt32((cmdKey >> 8) & 0xFF)
        for source in sources {
            guard let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { continue }
            let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue()
            guard let bytes = CFDataGetBytePtr(data) else { continue }
            let layout = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
            for code in 0..<128 {
                var dead: UInt32 = 0
                var length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDisplay), command,
                                            UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysMask),
                                            &dead, chars.count, &length, &chars)
                if status == noErr, length == 1,
                   String(utf16CodeUnits: chars, count: 1).lowercased() == String(character) {
                    return CGKeyCode(code)
                }
            }
        }
        return nil
    }
}
