import AppKit
import ApplicationServices
import UniformTypeIdentifiers

/// Files and pictures for the computer agent: find "the photo I just downloaded", put a file on
/// the clipboard so ⌘V pastes it where the user is looking, and fill a file dialog the page opened
/// ("upload karna hai"). WhatsApp's and Telegram's files are never found, copied or chosen.
extension MacTools {
    // MARK: Finding

    enum Kind: String, CaseIterable {
        case image, video, audio, pdf, document, folder, any

        func matches(_ type: UTType?, isFolder: Bool) -> Bool {
            switch self {
            case .any: return true
            case .folder: return isFolder
            case .image: return !isFolder && type?.conforms(to: .image) == true
            case .video: return !isFolder && type?.conforms(to: .movie) == true
            case .audio: return !isFolder && type?.conforms(to: .audio) == true
            case .pdf: return !isFolder && type?.conforms(to: .pdf) == true
            case .document:
                guard !isFolder, let type else { return false }
                return type.conforms(to: .pdf) || type.conforms(to: .text) || type.conforms(to: .presentation)
                    || type.conforms(to: .spreadsheet) || type.identifier.contains("word") || type.identifier.contains("document")
            }
        }
    }

    /// Where "downloads", "desktop", "screenshots"… are. Screenshots go where macOS saves them.
    nonisolated static func place(_ name: String?) -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let wanted = (name ?? "").trimmingCharacters(in: .whitespaces)
        if wanted.hasPrefix("/") || wanted.hasPrefix("~") {
            return URL(fileURLWithPath: (wanted as NSString).expandingTildeInPath, isDirectory: true)
        }
        switch wanted.lowercased() {
        case "downloads", "download": return home.appendingPathComponent("Downloads", isDirectory: true)
        case "desktop": return home.appendingPathComponent("Desktop", isDirectory: true)
        case "documents", "docs": return home.appendingPathComponent("Documents", isDirectory: true)
        case "pictures", "photos": return home.appendingPathComponent("Pictures", isDirectory: true)
        case "movies", "videos": return home.appendingPathComponent("Movies", isDirectory: true)
        case "screenshots", "screenshot":
            let saved = UserDefaults(suiteName: "com.apple.screencapture")?.string(forKey: "location")
            return URL(fileURLWithPath: ((saved ?? "~/Desktop") as NSString).expandingTildeInPath, isDirectory: true)
        default: return home
        }
    }

    /// Newest first: by when the file arrived in its folder (a download keeps its old modified date).
    func findFiles(query: String?, kind: String?, place name: String?, count: Int) async throws -> String {
        let kind = Kind(rawValue: (kind ?? "any").lowercased()) ?? .any
        let folder = Self.place(name)
        let limit = max(1, min(count, 25))
        var paths: [URL]
        if let query = firstText(query) {
            // Spotlight, by name, anywhere under the folder.
            paths = await Self.spotlight(query, in: folder)
        } else {
            let keys: [URLResourceKey] = [.isDirectoryKey, .isHiddenKey]
            let manager = FileManager.default
            var found: [URL] = (try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? []
            // Pictures and Documents keep things a level down.
            if ["pictures", "photos", "documents", "docs"].contains((name ?? "").lowercased()) {
                for sub in found where (try? sub.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true && !sub.pathExtension.contains("library") {
                    found += (try? manager.contentsOfDirectory(at: sub, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])) ?? []
                }
            }
            paths = found
        }
        let rows = paths.compactMap { url -> (URL, Date, String)? in
            guard !Guard.mentionsBlockedApp(url.path), !["download", "crdownload", "part"].contains(url.pathExtension.lowercased()) else { return nil }
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .contentTypeKey, .addedToDirectoryDateKey,
                                                           .contentModificationDateKey, .fileSizeKey, .isPackageKey])
            let isFolder = values?.isDirectory == true && values?.isPackage != true
            guard kind.matches(values?.contentType, isFolder: isFolder) else { return nil }
            let added = values?.addedToDirectoryDate ?? .distantPast
            let modified = values?.contentModificationDate ?? .distantPast
            let date = max(added, modified)
            let size = values?.fileSize.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) }
            let what = isFolder ? "folder" : (values?.contentType?.localizedDescription ?? url.pathExtension)
            return (url, date, [what, size].compactMap { $0 }.joined(separator: ", "))
        }
        .sorted { $0.1 > $1.1 }
        .prefix(limit)
        guard !rows.isEmpty else {
            return "Nothing \(kind == .any ? "" : "of kind \(kind.rawValue) ")found in \(folder.path)\(query.map { " for “\($0)”" } ?? "")."
        }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return rows.map { "\($0.0.path) — \($0.2), \(formatter.localizedString(for: $0.1, relativeTo: Date()))" }
            .joined(separator: "\n")
    }

    private nonisolated static func spotlight(_ query: String, in folder: URL) async -> [URL] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process(), output = Pipe()
                process.executableURL = URL(fileURLWithPath: "/usr/bin/mdfind")
                process.arguments = ["-onlyin", folder.path, "-name", query]
                process.standardOutput = output
                process.standardError = FileHandle.nullDevice
                do { try process.run() } catch { continuation.resume(returning: []); return }
                // A slow index is cut off after five seconds; the pipe then ends and the read returns.
                DispatchQueue.global().asyncAfter(deadline: .now() + 5) { if process.isRunning { process.terminate() } }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                let lines = String(decoding: data, as: UTF8.self).split(separator: "\n").prefix(400)
                continuation.resume(returning: lines.map { URL(fileURLWithPath: String($0)) })
            }
        }
    }

    // MARK: The clipboard

    /// A file goes on the clipboard as the file and, for a picture, as the picture too, so ⌘V
    /// pastes it into a document, a chat box, a canvas or a Finder folder alike.
    func copyToClipboard(path: String?, text: String?) throws -> String {
        let board = NSPasteboard.general
        if let path = firstText(path) {
            let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
            guard !Guard.mentionsBlockedApp(url.path) else { throw Failure(description: Safety.refusal) }
            guard FileManager.default.fileExists(atPath: url.path) else { throw Failure(description: "No file at \(url.path).") }
            let item = NSPasteboardItem()
            item.setString(url.absoluteString, forType: .fileURL)
            let type = UTType(filenameExtension: url.pathExtension)
            var picture = false
            if type?.conforms(to: .image) == true, let image = NSImage(contentsOf: url) {
                if let tiff = image.tiffRepresentation {
                    item.setData(tiff, forType: .tiff)
                    if type == .png, let data = try? Data(contentsOf: url) { item.setData(data, forType: .png) }
                    else if let rep = NSBitmapImageRep(data: tiff), let png = rep.representation(using: .png, properties: [:]) {
                        item.setData(png, forType: .png)
                    }
                    picture = true
                }
            }
            board.clearContents()
            board.writeObjects([item])
            return "Copied \(url.lastPathComponent)\(picture ? " (as a picture and as a file)" : "") to the clipboard. "
                + "Click where it should go, then press cmd+v."
        }
        guard let text, !text.isEmpty else { throw Failure(description: "Give a path or some text.") }
        guard !Guard.mentionsBlockedApp(text) else { throw Failure(description: Safety.refusal) }
        board.clearContents()
        board.setString(text, forType: .string)
        return "Copied \(text.count) characters to the clipboard."
    }

    // MARK: A file dialog

    /// Fills the open or upload dialog in front with one file: Go to Folder, the path, Return, then
    /// the dialog's own Open/Upload button. A save dialog is never filled in.
    func chooseFile(_ path: String) async throws -> String {
        let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        guard !Guard.mentionsBlockedApp(url.path) else { throw Failure(description: Safety.refusal) }
        guard FileManager.default.fileExists(atPath: url.path) else { throw Failure(description: "No file at \(url.path).") }
        guard let front = NSWorkspace.shared.frontmostApplication, !Safety.blocked(bundleID: front.bundleIdentifier ?? "") else {
            throw Failure(description: Safety.refusal)
        }
        let app = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 1)
        guard Self.openPanel(in: app) != nil else {
            throw Failure(description: "No open or upload dialog is showing in \(front.localizedName ?? "the front app"). "
                          + "Click the page's upload button first, then call choose_file.")
        }
        // Go to Folder: ⌘⇧G, then the path in its field.
        _ = try await key("cmd+shift+g")
        var field: AXUIElement?
        for _ in 0..<15 {
            try await Task.sleep(for: .milliseconds(100))
            if let focused = Self.axElement(app, kAXFocusedUIElementAttribute),
               ["AXTextField", "AXComboBox", "AXSearchField"].contains(Self.text(focused, kAXRoleAttribute) ?? "") {
                field = focused
                break
            }
        }
        guard let field else { throw Failure(description: "The dialog's Go to Folder box didn't open. Read the window and try its controls.") }
        if AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, url.path as CFString) != .success {
            _ = try await key("cmd+a")
            _ = try await type(url.path)
        }
        try await Task.sleep(for: .milliseconds(250))
        _ = try await key("return")
        try await Task.sleep(for: .milliseconds(700))
        // The file is selected in the dialog now; its default button opens it.
        guard let current = Self.openPanel(in: app) else {
            return "Chose \(url.lastPathComponent): the dialog closed. Look at the page to check it took the file."
        }
        let button = Self.axElement(current, kAXDefaultButtonAttribute)
        let title = button.flatMap { Self.text($0, kAXTitleAttribute) } ?? "the default button"
        if let button, AXUIElementPerformAction(button, kAXPressAction as CFString) == .success {
        } else {
            _ = try await key("return")
        }
        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(120))
            if Self.openPanel(in: app) == nil {
                return "Chose \(url.lastPathComponent) (pressed \(title)). Look at the page to check it took the file."
            }
        }
        throw Failure(description: "The dialog is still open after choosing \(url.lastPathComponent). Read the window to see what it shows.")
    }

    /// An open or upload dialog of the front app: a window or sheet with a file list, a Cancel
    /// button and a default button that opens, chooses or uploads (never Save or Export).
    nonisolated static func openPanel(in app: AXUIElement) -> AXUIElement? {
        var candidates: [AXUIElement] = []
        for window in (ax(app, kAXWindowsAttribute) as? [AXUIElement]) ?? [] {
            candidates.append(window)
            for child in (ax(window, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where text(child, kAXRoleAttribute) == "AXSheet" {
                candidates.append(child)
            }
        }
        for candidate in candidates {
            guard let defaultButton = axElement(candidate, kAXDefaultButtonAttribute), ax(candidate, kAXCancelButtonAttribute) != nil else { continue }
            let title = (text(defaultButton, kAXTitleAttribute) ?? "").lowercased()
            guard opens(title), hasFileList(candidate) else { continue }
            return candidate
        }
        return nil
    }

    /// The dialog's button reads like taking a file in, not writing one out.
    nonisolated static func opens(_ title: String) -> Bool {
        let title = title.lowercased()
        let never = ["save", "export", "replace", "delete", "move", "share", "print"]
        if never.contains(where: title.contains) { return false }
        let words = ["open", "choose", "upload", "select", "insert", "attach", "add", "import", "use", "ok", "done", "go"]
        return words.contains(where: title.contains)
    }

    private nonisolated static func hasFileList(_ element: AXUIElement, depth: Int = 0) -> Bool {
        guard depth < 9 else { return false }
        for child in (ax(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
            if ["AXOutline", "AXBrowser", "AXList", "AXTable"].contains(text(child, kAXRoleAttribute) ?? "") { return true }
            if hasFileList(child, depth: depth + 1) { return true }
        }
        return false
    }

    private nonisolated static func ax(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var raw: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &raw) == .success else { return nil }
        if let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() { AXUIElementSetMessagingTimeout(raw as! AXUIElement, 1) }
        return raw
    }

    private nonisolated static func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
        guard let raw = ax(element, name), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    private nonisolated static func text(_ element: AXUIElement, _ name: String) -> String? {
        ax(element, name) as? String
    }
}
