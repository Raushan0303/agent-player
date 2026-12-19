import AppKit
import ApplicationServices
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// What the user is looking at when they speak, so "yahan", "isko", "ye number" and "is photo ko"
/// mean the same thing to every brain: the app and window in front, the page, the field with the
/// focus, the selected text, what the pointer is on, Finder's selection, the other windows, what
/// kind of thing is on the clipboard, Vesper Core's view, and a picture of the screen.
/// WhatsApp and Telegram are never in it: not their windows, titles, pages, text or picture.
struct ScreenSnapshot: Sendable, Equatable {
    var at = Date()
    var app = ""
    var bundle = ""
    var window: String?
    /// The page in front, when the window is a browser: host and path, never the query.
    var url: String?
    /// The field with the keyboard focus: "text field “Short description”".
    var focus: String?
    var selection: String?
    /// Screen points from the top-left of the main display: what `click` takes.
    var pointer = CGPoint.zero
    /// What is under the pointer: "image “App icon”", "button “Upload” in Google Chrome".
    var under: String?
    /// Finder's selected files, when Finder is in front.
    var files: [String] = []
    /// Windows on screen, front to back: "Finder — “Downloads”".
    var windows: [String] = []
    /// What kind of thing is on the clipboard, never the text itself.
    var clipboard: String?
    /// Vesper Core's view and what the pointer is on there, while its window is on screen.
    var core: String?
    /// WhatsApp or Telegram is in front: nothing of it is read.
    var privateFront = false
    var picture: Picture?

    struct Picture: Sendable, Equatable {
        /// JPEG small enough for the model to read quickly.
        var jpeg: Data
        /// The same screen at full size, for sending to a session.
        var file: String?
        /// The display in screen points, and how many points one picture pixel is.
        var display: CGRect
        var pointsPerPixel: Double
    }

    /// "Google Chrome — “Store listing · Play Console”": what the conversation remembers.
    var label: String? {
        if privateFront { return "a private app" }
        guard !app.isEmpty else { return nil }
        guard let window = firstText(window) else { return app }
        return "\(app) — “\(window.prefix(70))”"
    }

    /// A few short facts for the reflex, which pays for every word.
    var brief: String {
        var parts: [String] = []
        if privateFront {
            parts.append("Front app: WhatsApp or Telegram (private, not read)")
        } else {
            var front = "Front app: \(app.isEmpty ? "none" : app)"
            if let window = firstText(window) { front += ", window “\(window.prefix(90))”" }
            if let url { front += " (\(url.prefix(90)))" }
            parts.append(front)
            if let focus { parts.append("Typing goes into: \(focus)") }
            if let selection { parts.append("Selected text: “\(selection.prefix(200))”") }
        }
        if let under { parts.append("Pointer on: \(under)") }
        if !files.isEmpty { parts.append("Selected in Finder: " + files.prefix(3).joined(separator: ", ")) }
        if let core { parts.append("Vesper Core: \(core)") }
        return parts.joined(separator: ". ") + "."
    }

    /// Everything, one fact a line, for the planner and the computer agent.
    var detail: String {
        var lines: [String] = []
        if privateFront {
            lines.append("In front: WhatsApp or Telegram. Private: nothing of it is read or shown.")
        } else {
            var front = "In front: \(app.isEmpty ? "no app" : app)"
            if let window = firstText(window) { front += " — window “\(window.prefix(140))”" }
            lines.append(front)
            if let url { lines.append("Page: \(url)") }
            if let focus { lines.append("Keyboard focus: \(focus)") }
            if let selection { lines.append("Selected text: “\(selection)”") }
        }
        var point = "Pointer: at \(Int(pointer.x)),\(Int(pointer.y)) (screen points)"
        if let under { point += " on \(under)" }
        lines.append(point)
        if !files.isEmpty { lines.append("Selected in Finder: " + files.joined(separator: ", ")) }
        if let core { lines.append("Vesper Core window: \(core)") }
        if !windows.isEmpty { lines.append("Windows on screen, front to back: " + windows.joined(separator: "; ")) }
        if let clipboard { lines.append("Clipboard: \(clipboard)") }
        if let picture {
            let x = Int(((pointer.x - picture.display.minX) / picture.pointsPerPixel).rounded())
            let y = Int(((pointer.y - picture.display.minY) / picture.pointsPerPixel).rounded())
            var line = "Picture: attached, the display at \(Int(picture.display.minX)),\(Int(picture.display.minY))"
                + " to \(Int(picture.display.maxX)),\(Int(picture.display.maxY)) in screen points; one picture pixel is "
                + String(format: "%.3f", picture.pointsPerPixel) + " points, so screen x = \(Int(picture.display.minX)) + pixel x × "
                + String(format: "%.3f", picture.pointsPerPixel) + ". The pointer is at picture pixel \(x),\(y)."
            if let file = picture.file { line += " Full-size copy: \(file)" }
            lines.append(line)
        }
        return lines.joined(separator: "\n")
    }
}

/// Takes the snapshot. The reading of other apps runs off the main thread, so a hung app can
/// cost a turn a moment at most and never freezes the orb.
@MainActor
enum ScreenContext {
    /// Vesper Core's view and what the pointer is on, while its window is on screen (set by the app).
    static var core: (@MainActor () async -> String?)?
    /// Browsers asked to build their accessibility tree, so the page's address can be read.
    private static var askedTree: Set<pid_t> = []

    nonisolated static let browsers: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary", "com.brave.Browser",
        "com.microsoft.edgemac", "company.thebrowser.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera",
        "ai.perplexity.comet", "org.chromium.Chromium", "com.apple.Safari", "com.apple.SafariTechnologyPreview",
        "org.mozilla.firefox",
    ]

    static func capture(picture wanted: Bool = true) async -> ScreenSnapshot {
        let started = Date()
        let front = NSWorkspace.shared.frontmostApplication
        let pid = front?.processIdentifier ?? 0
        let bundle = front?.bundleIdentifier ?? ""
        let name = front?.localizedName ?? ""
        let location = NSEvent.mouseLocation
        let top = NSScreen.screens.first?.frame.maxY ?? 0
        let pointer = CGPoint(x: location.x, y: top - location.y)
        let own = ProcessInfo.processInfo.processIdentifier
        let apps = Dictionary(NSWorkspace.shared.runningApplications.map {
            ($0.processIdentifier, Reader.App(name: $0.localizedName ?? "", bundle: $0.bundleIdentifier ?? ""))
        }, uniquingKeysWith: { first, _ in first })
        askTree(pid: pid, bundle: bundle)
        async let reading = Task.detached(priority: .userInitiated) {
            Reader.read(pid: pid, bundle: bundle, name: name, pointer: pointer, own: own, apps: apps)
        }.value
        async let shot: ScreenSnapshot.Picture? = wanted
            ? Task.detached(priority: .userInitiated) { await Reader.picture(pointer: pointer) }.value : nil
        var snapshot = await reading
        snapshot.clipboard = clipboard()
        if bundle == "com.apple.finder", !snapshot.privateFront { snapshot.files = await finderSelection() }
        if let core { snapshot.core = await core() }
        snapshot.picture = await shot
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        // What was read, never what it says.
        Log.note("screen: read in \(ms) ms (\(snapshot.privateFront ? "private app" : "app")"
                 + (snapshot.url != nil ? ", page" : "") + (snapshot.selection != nil ? ", selection" : "")
                 + (snapshot.under != nil ? ", pointer" : "") + (snapshot.files.isEmpty ? "" : ", \(snapshot.files.count) files")
                 + (snapshot.picture != nil ? ", picture" : ", no picture") + ")")
        return snapshot
    }

    /// A Chromium browser builds the accessibility tree that holds the page's address only when
    /// asked, once per process.
    static func askTree(pid: pid_t, bundle: String) {
        guard browsers.contains(bundle), bundle != "com.apple.Safari", pid > 0, !askedTree.contains(pid), AXIsProcessTrusted() else { return }
        askedTree.insert(pid)
        AXUIElementSetAttributeValue(AXUIElementCreateApplication(pid), "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }

    /// The kind of thing on the clipboard. Text is only counted: a copied password must never
    /// reach a model. The agent reads it with pbpaste when the user asks about it.
    static func clipboard() -> String? {
        let board = NSPasteboard.general
        guard let types = board.types, !types.isEmpty else { return nil }
        if types.contains(where: { $0.rawValue == "org.nspasteboard.ConcealedType" }) { return "something marked private" }
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            let kept = urls.filter { !Guard.mentionsBlockedApp($0.path) }
            guard !kept.isEmpty else { return nil }
            return (kept.count == 1 ? "a copied file: " : "\(kept.count) copied files: ") + kept.prefix(3).map(\.path).joined(separator: ", ")
        }
        if types.contains(.png) || types.contains(.tiff) { return "a copied image (cmd+v pastes it)" }
        if let text = board.string(forType: .string), !text.isEmpty { return "copied text, \(text.count) characters (pbpaste reads it)" }
        return nil
    }

    /// The files selected in Finder's front window, through Finder's own AppleScript.
    static func finderSelection() async -> [String] {
        let script = """
        tell application "Finder" to set picked to selection as alias list
        set out to ""
        repeat with f in picked
            set out to out & POSIX path of f & linefeed
        end repeat
        return out
        """
        guard let output = await Osascript.run(script, timeout: 1.5) else { return [] }
        return output.split(separator: "\n").map(String.init).filter { !$0.isEmpty && !Guard.mentionsBlockedApp($0) }.prefix(12).map { $0 }
    }

    // MARK: The reading, off the main thread

    enum Reader {
        struct App: Sendable { let name: String; let bundle: String }

        private static let timeout: Float = 0.2

        nonisolated static func read(pid: pid_t, bundle: String, name: String, pointer: CGPoint, own: pid_t,
                                     apps: [pid_t: App]) -> ScreenSnapshot {
            var shot = ScreenSnapshot()
            shot.app = name
            shot.bundle = bundle
            shot.pointer = pointer
            if Dictation.blockedApp(bundle: bundle, name: name) {
                shot.privateFront = true
                shot.app = ""
                shot.bundle = ""
            }
            shot.windows = windows(apps: apps, own: own)
            guard AXIsProcessTrusted() else { return shot }
            // Vesper's own windows are described by the page itself (ScreenContext.core): its
            // accessibility is served on the main thread, which is waiting for this.
            if !shot.privateFront, pid > 0, pid != own {
                let app = fast(AXUIElementCreateApplication(pid))
                var hung = false
                let window = element(app, kAXFocusedWindowAttribute, hung: &hung)
                    ?? (hung ? nil : element(app, kAXMainWindowAttribute, hung: &hung))
                if let window {
                    shot.window = string(window, kAXTitleAttribute).map { clip($0, 160) }
                }
                if !hung, let focused = element(app, kAXFocusedUIElementAttribute, hung: &hung) {
                    let role = string(focused, kAXRoleAttribute) ?? ""
                    let subrole = string(focused, kAXSubroleAttribute) ?? ""
                    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
                        shot.focus = "a password field"
                    } else {
                        if !["AXWindow", "AXApplication", "AXWebArea", "AXScrollArea", "AXGroup", "AXSplitGroup"].contains(role) {
                            shot.focus = describe(focused)
                        }
                        if let selected = string(focused, kAXSelectedTextAttribute) { shot.selection = clip(selected, 600) }
                    }
                    shot.url = webAddress(above: focused)
                }
                if !hung, shot.url == nil, let window, ScreenContext.browsers.contains(bundle) {
                    shot.url = webAddress(inside: window)
                }
            }
            // What the pointer is on, in whichever app that is.
            let system = fast(AXUIElementCreateSystemWide())
            var hit: AXUIElement?
            var underFront = false
            if AXUIElementCopyElementAtPosition(system, Float(pointer.x), Float(pointer.y), &hit) == .success, let hit {
                var owner: pid_t = 0
                AXUIElementGetPid(hit, &owner)
                let app = apps[owner]
                if owner != own, !Dictation.blockedApp(bundle: app?.bundle, name: app?.name),
                   let what = describe(fast(hit)), !Guard.mentionsBlockedApp(what) {
                    underFront = owner == pid
                    shot.under = what + (underFront || app == nil ? "" : " in \(app!.name)")
                }
            }
            // A page of WhatsApp or Telegram in a browser is as private as the app.
            if let address = shot.url, let host = URL(string: address)?.host, Safety.blocked(host: host) {
                shot.privateFront = true
            }
            if Guard.mentionsBlockedApp((shot.window ?? "") + " " + (shot.url ?? "")) { shot.privateFront = true }
            if shot.privateFront {
                shot.app = ""
                shot.bundle = ""
                shot.window = nil
                shot.url = nil
                shot.focus = nil
                shot.selection = nil
                if underFront { shot.under = nil }
            }
            return shot
        }

        /// The display the pointer is on, without WhatsApp, Telegram or Vesper's own orb and
        /// cards (its Core window is an ordinary window and stays). The cursor shows where "here" is.
        nonisolated static func picture(pointer: CGPoint, save keep: Bool = true) async -> ScreenSnapshot.Picture? {
            guard CGPreflightScreenCaptureAccess() else { return nil } // never prompts in the middle of a turn
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let display = content.displays.first { CGDisplayBounds($0.displayID).contains(pointer) }
                    ?? content.displays.first { $0.displayID == CGMainDisplayID() } ?? content.displays.first
                guard let display else { return nil }
                let own = Bundle.main.bundleIdentifier ?? "in.vesper.mac"
                let hidden = content.windows.filter { window in
                    let bundle = window.owningApplication?.bundleIdentifier ?? ""
                    if Safety.blocked(bundleID: bundle) { return true }
                    if bundle == own && window.windowLayer != 0 { return true }
                    return Guard.mentionsBlockedApp(window.title ?? "")
                }
                let filter = SCContentFilter(display: display, excludingWindows: hidden)
                let frame = CGDisplayBounds(display.displayID)
                let scale = CGFloat(filter.pointPixelScale)
                let configuration = SCStreamConfiguration()
                configuration.width = Int(frame.width * scale)
                configuration.height = Int(frame.height * scale)
                configuration.showsCursor = true
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                let long = Double(max(image.width, image.height)), target = 1456.0
                let small = long > target ? resized(image, by: target / long) ?? image : image
                guard let jpeg = jpeg(small, quality: 0.72) else { return nil }
                let file = keep ? Self.jpeg(image, quality: 0.85).flatMap(save) : nil
                return .init(jpeg: jpeg, file: file, display: frame, pointsPerPixel: Double(frame.width) / Double(small.width))
            } catch {
                return nil
            }
        }

        /// Windows on screen, front to back, by app and title.
        nonisolated static func windows(apps: [pid_t: App], own: pid_t) -> [String] {
            let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
            var names: [String] = []
            var seen = Set<String>()
            for window in info {
                guard (window[kCGWindowLayer as String] as? Int) == 0,
                      let owner = window[kCGWindowOwnerPID as String] as? Int32,
                      let bounds = window[kCGWindowBounds as String] as? [String: Any],
                      let width = bounds["Width"] as? Double, let height = bounds["Height"] as? Double,
                      width > 160, height > 100, (window[kCGWindowAlpha as String] as? Double ?? 1) > 0.05 else { continue }
                let app = apps[owner]
                let appName = app?.name ?? (window[kCGWindowOwnerName as String] as? String) ?? "?"
                let title = (window[kCGWindowName as String] as? String).flatMap { firstText($0) }
                if Dictation.blockedApp(bundle: app?.bundle, name: appName) || Guard.mentionsBlockedApp(appName + " " + (title ?? "")) { continue }
                var name = owner == own ? "Vesper" : appName
                if let title { name += " — “\(clip(title, 70))”" }
                guard seen.insert(name).inserted else { continue }
                names.append(name)
                if names.count == 7 { break }
            }
            return names
        }

        /// "button “Upload”", "image in link “Snap Notes”", "text “₹4,999”": what a person would call it.
        nonisolated static func describe(_ element: AXUIElement) -> String? {
            let role = string(element, kAXRoleAttribute) ?? ""
            if role == "AXSecureTextField" || string(element, kAXSubroleAttribute) == "AXSecureTextField" { return "a password field" }
            let kind = string(element, kAXRoleDescriptionAttribute) ?? role.replacingOccurrences(of: "AX", with: "").lowercased()
            if let label = label(element, role: role) { return "\(kind) “\(label)”" }
            var node = element
            for _ in 0..<3 {
                guard let parent = Self.element(node, kAXParentAttribute) else { break }
                let parentRole = string(parent, kAXRoleAttribute) ?? ""
                if ["AXWindow", "AXApplication", "AXWebArea"].contains(parentRole) { break }
                if let label = label(parent, role: parentRole) {
                    let parentKind = string(parent, kAXRoleDescriptionAttribute) ?? parentRole.replacingOccurrences(of: "AX", with: "").lowercased()
                    return "\(kind) in \(parentKind) “\(label)”"
                }
                node = parent
            }
            return kind.isEmpty ? nil : kind
        }

        private nonisolated static func label(_ element: AXUIElement, role: String) -> String? {
            for name in [kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue"] {
                if let text = string(element, name) { return clip(text, 90) }
            }
            let valued: Set<String> = ["AXStaticText", "AXHeading", "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField",
                                       "AXCell", "AXLink", "AXButton", "AXMenuItem", "AXPopUpButton"]
            if valued.contains(role), let raw = value(element, kAXValueAttribute) as? String, let text = firstText(raw) {
                return clip(text, 90)
            }
            return string(element, kAXHelpAttribute).map { clip($0, 90) }
        }

        /// The front window's title and, in a browser, its page's address (for the day's record).
        nonisolated static func frontWindow(pid: pid_t, browser: Bool) -> (title: String?, address: String?) {
            guard AXIsProcessTrusted(), pid > 0 else { return (nil, nil) }
            let app = fast(AXUIElementCreateApplication(pid))
            var hung = false
            guard let window = element(app, kAXFocusedWindowAttribute, hung: &hung)
                    ?? (hung ? nil : element(app, kAXMainWindowAttribute, hung: &hung)) else { return (nil, nil) }
            let title = string(window, kAXTitleAttribute).map { clip($0, 160) }
            guard browser, !hung else { return (title, nil) }
            return (title, webAddress(inside: window))
        }

        /// The address of the web page around an element: host and path, never the query, which
        /// can hold tokens.
        nonisolated static func webAddress(above element: AXUIElement) -> String? {
            var node: AXUIElement? = element
            for _ in 0..<40 {
                guard let current = node else { break }
                if string(current, kAXRoleAttribute) == "AXWebArea", let url = value(current, "AXURL") as? URL {
                    return address(url)
                }
                node = Self.element(current, kAXParentAttribute)
            }
            return nil
        }

        /// The page in a browser window when the focus isn't on it: its web area, breadth first.
        nonisolated static func webAddress(inside window: AXUIElement) -> String? {
            var queue = [window]
            var visited = 0
            while !queue.isEmpty, visited < 160 {
                let node = queue.removeFirst()
                visited += 1
                if string(node, kAXRoleAttribute) == "AXWebArea" {
                    if let url = value(node, "AXURL") as? URL { return address(url) }
                    continue
                }
                if let children = value(node, kAXChildrenAttribute) as? [AXUIElement] {
                    queue += children.prefix(40).map(fast)
                }
            }
            return nil
        }

        nonisolated static func address(_ url: URL) -> String? {
            guard let scheme = url.scheme?.lowercased() else { return nil }
            if scheme == "file" { return url.path }
            guard scheme == "http" || scheme == "https", let host = url.host else { return nil }
            var text = host + (url.port.map { ":\($0)" } ?? "") + url.path
            if url.query != nil { text += "?…" }
            return clip(text, 200)
        }

        private nonisolated static func fast(_ element: AXUIElement) -> AXUIElement {
            AXUIElementSetMessagingTimeout(element, timeout)
            return element
        }

        private nonisolated static func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
            var raw: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, name as CFString, &raw) == .success else { return nil }
            return raw
        }

        private nonisolated static func element(_ element: AXUIElement, _ name: String) -> AXUIElement? {
            var hung = false
            return Self.element(element, name, hung: &hung)
        }

        /// `hung` turns true when the app didn't answer in time: nothing more is asked of it.
        private nonisolated static func element(_ element: AXUIElement, _ name: String, hung: inout Bool) -> AXUIElement? {
            var raw: CFTypeRef?
            let error = AXUIElementCopyAttributeValue(element, name as CFString, &raw)
            if error == .cannotComplete { hung = true }
            guard error == .success, let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
            return fast(raw as! AXUIElement)
        }

        private nonisolated static func string(_ element: AXUIElement, _ name: String) -> String? {
            (value(element, name) as? String).flatMap { firstText($0) }
        }

        nonisolated static func clip(_ text: String, _ limit: Int) -> String {
            let flat = text.split(whereSeparator: \.isNewline).joined(separator: " ")
            return flat.count > limit ? String(flat.prefix(limit - 1)) + "…" : flat
        }

        private nonisolated static func resized(_ image: CGImage, by factor: Double) -> CGImage? {
            let width = max(1, Int(Double(image.width) * factor)), height = max(1, Int(Double(image.height) * factor))
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                          space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return context.makeImage()
        }

        nonisolated static func jpeg(_ image: CGImage, quality: Double) -> Data? {
            let data = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(destination) else { return nil }
            return data as Data
        }

        /// Kept an hour in Vesper's cache folder, readable only by the user.
        nonisolated static func save(_ jpeg: Data) -> String? {
            let manager = FileManager.default
            let folder = manager.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("Vesper/Screens", isDirectory: true)
            do {
                try manager.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
                let cutoff = Date().addingTimeInterval(-3600)
                for old in (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
                    let date = (try? old.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    if date < cutoff { try? manager.removeItem(at: old) }
                }
                let stamp = DateFormatter()
                stamp.locale = Locale(identifier: "en_US_POSIX")
                stamp.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
                let file = folder.appendingPathComponent("Screen \(stamp.string(from: Date())).jpg")
                try jpeg.write(to: file, options: .atomic)
                try? manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
                return file.path
            } catch {
                return nil
            }
        }
    }
}

/// A short AppleScript through osascript, with a time limit: a permission prompt or a busy app
/// never holds a turn.
enum Osascript {
    static func run(_ source: String, timeout: Double) async -> String? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process(), output = Pipe()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
                process.arguments = ["-e", source]
                process.standardOutput = output
                process.standardError = FileHandle.nullDevice
                do { try process.run() } catch { continuation.resume(returning: nil); return }
                // Read while it runs: a long answer (every open tab) would otherwise fill the pipe
                // and hold osascript until the time limit.
                let read = Collected()
                let reading = DispatchGroup()
                reading.enter()
                DispatchQueue.global(qos: .userInitiated).async {
                    read.data = output.fileHandleForReading.readDataToEndOfFile()
                    reading.leave()
                }
                let deadline = Date().addingTimeInterval(timeout)
                while process.isRunning, Date() < deadline { usleep(20_000) }
                if process.isRunning {
                    process.terminate()
                    continuation.resume(returning: nil)
                    return
                }
                _ = reading.wait(timeout: .now() + 1)
                guard process.terminationStatus == 0 else { continuation.resume(returning: nil); return }
                continuation.resume(returning: String(data: read.data, encoding: .utf8))
            }
        }
    }
}

/// What a pipe gave, handed from the thread that read it.
private final class Collected: @unchecked Sendable {
    var data = Data()
}
