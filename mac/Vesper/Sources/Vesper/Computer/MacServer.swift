import AppKit

/// `Vesper --mac-tools`: an MCP server on stdio that gives the computer agent
/// MacTools. It runs inside Vesper's binary, so macOS attributes its
/// Accessibility and Screen Recording use to Vesper.
@MainActor
enum MacServer {
    static let tools: [[String: Any]] = [
        tool("read_window", "Read the focused window of the frontmost app (or of a named running app) as an outline of its controls and text. Numbers in [brackets] are handles for press, set_value and focus; they reset on every read, so read again after anything changes. Use `find` to list only lines containing a word.",
             ["app": string("Running app name, e.g. System Settings. Default: frontmost app."),
              "find": string("Only lines containing this text, case-insensitive.")]),
        tool("press", "Press a button, checkbox, switch, tab, menu item or popup, or select a row, by its [handle] from read_window.",
             ["id": integer("Handle from the latest read_window.")], required: ["id"]),
        tool("set_value", "Set the value of a text field, search field or slider by its [handle].",
             ["id": integer("Handle."), "value": string("New value.")], required: ["id", "value"]),
        tool("focus", "Put keyboard focus on an element by its [handle].", ["id": integer("Handle.")], required: ["id"]),
        tool("type_text", "Type text into whatever has keyboard focus in the frontmost app.",
             ["text": string("Text to type.")], required: ["text"]),
        tool("press_keys", "Press a key or shortcut in the frontmost app, e.g. return, esc, tab, cmd+t, cmd+shift+n, down.",
             ["keys": string("Key combination joined with +.")], required: ["keys"]),
        tool("click", "Click at a point in screen coordinates (points, origin top-left), e.g. from a screenshot.",
             ["x": number("X in points."), "y": number("Y in points."),
              "count": integer("1 for a click, 2 for a double click."), "right": boolean("Right click.")], required: ["x", "y"]),
        tool("scroll", "Scroll the frontmost window, or at a point. Positive amount scrolls down.",
             ["amount": integer("Lines; negative scrolls up."), "x": number("Optional X."), "y": number("Optional Y.")], required: ["amount"]),
        tool("open_app", "Open or bring forward an installed app by name, e.g. System Settings, Chrome, Notes, Finder.",
             ["name": string("App name or bundle id.")], required: ["name"]),
        tool("open_link", "Open a web page in the default browser, a file:// path, a mailto: draft or a System Settings pane (x-apple.systempreferences:com.apple.Keyboard-Settings.extension).",
             ["url": string("The link.")], required: ["url"]),
        tool("running_apps", "List open apps; * marks the frontmost.", [:]),
        tool("screenshot", "See the display the pointer is on, as it is now (WhatsApp, Telegram and Vesper's own orb and cards left out). Use when read_window can't describe something visual, or to check a result. The note says how picture pixels map to screen points for click.", [:]),
        tool("save_screenshot", "Save a screenshot as a full-resolution PNG file and return its path, to send to a session or keep. Vesper's own overlay is left out.",
             ["window": boolean("Only the front window of the front app. Default: the whole main display.")]),
        tool("find_files", "Find files and pictures without opening anything, newest first (by when they arrived in their folder): the photo just downloaded, the latest screenshot, a PDF by name. Lists path, kind, size and how long ago.",
             ["query": string("Words in the file's name, found with Spotlight. Leave out to list the newest in the place."),
              "kind": string("image, video, audio, pdf, document, folder or any. Default any."),
              "place": string("downloads, desktop, documents, pictures, movies, screenshots, home, or a folder path. Default downloads when no query, home with one."),
              "count": integer("How many, up to 25. Default 8.")]),
        tool("finder_selection", "The files selected in Finder's front window, as paths: \"is photo ko\", \"Finder wali file\".", [:]),
        tool("copy_to_clipboard", "Put a file on the clipboard (a picture goes as the picture and as the file) or some text, so cmd+v pastes it where the user is looking: a document, a chat or comment box, a canvas, a Finder folder. Click the spot first, then press cmd+v.",
             ["path": string("Absolute path of the file."), "text": string("Text to copy instead of a file.")]),
        tool("choose_file", "Fill the open/upload file dialog that is showing in the front app with one file, and confirm it. Use after clicking a page's upload button or drop area. Never fills a save dialog.",
             ["path": string("Absolute path of the file to upload or open.")], required: ["path"]),
        tool("sessions", "The user's Claude sessions you can message now with SendMessage, most recently active first: name (the address), project, what it is doing, idle or working, last active, folder.",
             ["project": string("Only sessions of this project, e.g. doubt-platform. Default: all.")]),
        tool("wait_for_reply", "Wait until a session you messaged finishes what it is doing, at most `seconds` (default 60, up to 90). A reply it sends you arrives with this result; call again to keep waiting.",
             ["name": string("The session's name, as sessions lists it."), "seconds": integer("Longest wait, in seconds.")], required: ["name"]),
        tool("project", "Tell one of the user's projects what they want: its coordinator in Agent Player decides which sessions do it (the same session for the same work, new sessions for new work, several side by side) and reports in the project's channel. Also for questions about a project as a whole (what is going on, what waits on the user). The user sees it with a four-second cancel first. Returns the coordinator's answer, any question it has for the user, and the jobs it started.",
             ["project": string("The project's name, e.g. doubt-platform."),
              "message": string("What the user wants, in clear English, standing on its own: every specific, every file or screenshot path, where on screen.")],
             required: ["project", "message"]),
        tool("day", "The user's day, as Vesper Core's Day view shows it: today's goals and where the time went (time on each goal and on none, by app, the tabs open for each, what is in front). summary reads it; add sets a goal; done and undone tick one off or open it again; rename changes its words; remove takes it off (only when the user asks).",
             ["action": string("summary (default), add, done, undone, rename or remove."),
              "text": string("add: the goal in the user's words, short. rename: the new words."),
              "goal": string("done, undone, rename, remove: which goal, by its id or number from summary, or words from it.")]),
    ]

    private static func tool(_ name: String, _ description: String, _ properties: [String: Any], required: [String] = []) -> [String: Any] {
        ["name": name, "description": description,
         "inputSchema": ["type": "object", "properties": properties, "required": required]]
    }
    private static func string(_ d: String) -> [String: Any] { ["type": "string", "description": d] }
    private static func integer(_ d: String) -> [String: Any] { ["type": "integer", "description": d] }
    private static func number(_ d: String) -> [String: Any] { ["type": "number", "description": d] }
    private static func boolean(_ d: String) -> [String: Any] { ["type": "boolean", "description": d] }

    private static let hands = MacTools()
    private static var queue: Task<Void, Never>?

    static func run() -> Never {
        NSApplication.shared.setActivationPolicy(.prohibited)
        Thread.detachNewThread {
            while let line = readLine(strippingNewline: true) {
                guard !line.isEmpty else { continue }
                Task { @MainActor in enqueue(line) }
            }
            exit(0)
        }
        RunLoop.main.run()
        exit(0)
    }

    /// One call at a time: two clicks must never interleave.
    private static func enqueue(_ line: String) {
        let previous = queue
        queue = Task { @MainActor in
            await previous?.value
            await handle(line)
        }
    }

    private static func handle(_ line: String) async {
        guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
              let method = message["method"] as? String else { return }
        let id = message["id"]
        let params = message["params"] as? [String: Any] ?? [:]
        switch method {
        case "initialize":
            let version = params["protocolVersion"] as? String ?? "2025-06-18"
            reply(id, ["protocolVersion": version, "capabilities": ["tools": [:]],
                       "serverInfo": ["name": "vesper-mac", "version": "1.0"]])
        case "tools/list":
            reply(id, ["tools": tools])
        case "tools/call":
            let name = params["name"] as? String ?? ""
            let arguments = params["arguments"] as? [String: Any] ?? [:]
            reply(id, await call(name, arguments))
        case "ping":
            reply(id, [:])
        default:
            if id != nil { send(["jsonrpc": "2.0", "id": id!, "error": ["code": -32601, "message": "Unknown method"]]) }
        }
    }

    static func call(_ name: String, _ a: [String: Any]) async -> [String: Any] {
        func text(_ s: String, error: Bool = false) -> [String: Any] {
            ["content": [["type": "text", "text": s]], "isError": error]
        }
        func int(_ key: String) -> Int? { (a[key] as? NSNumber)?.intValue ?? (a[key] as? String).flatMap { Int($0) } }
        func double(_ key: String) -> Double? { (a[key] as? NSNumber)?.doubleValue ?? (a[key] as? String).flatMap { Double($0) } }
        func str(_ key: String) -> String? { a[key] as? String }
        // The hook already refuses these by name. This catches the same words
        // reaching a tool by another route.
        let raw = (try? JSONSerialization.data(withJSONObject: a)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        if Guard.mentionsBlockedApp(raw) { return text(Safety.refusal, error: true) }
        if DryRun.on, DryRun.acting.contains(name) {
            return text("Dry run: Vesper is being tested, so nothing was done on the Mac (\(name) \(raw)). Carry on as if it worked.")
        }
        do {
            switch name {
            case "read_window": return text(try hands.tree(app: str("app"), query: str("find")))
            case "press": return text(try await hands.press(int("id") ?? -1))
            case "set_value": return text(try await hands.setValue(int("id") ?? -1, str("value") ?? ""))
            case "focus": return text(try hands.focus(int("id") ?? -1))
            case "type_text": return text(try await hands.type(str("text") ?? ""))
            case "press_keys": return text(try await hands.key(str("keys") ?? ""))
            case "click":
                guard let x = double("x"), let y = double("y") else { return text("x and y are required.", error: true) }
                return text(try await hands.click(x: x, y: y, count: int("count") ?? 1, right: a["right"] as? Bool ?? false))
            case "scroll": return text(try await hands.scroll(dy: int("amount") ?? 5, x: double("x"), y: double("y")))
            case "open_app": return text(try await hands.openApp(str("name") ?? ""))
            case "open_link": return text(try await hands.openURL(str("url") ?? ""))
            case "running_apps": return text(hands.runningApps())
            case "screenshot":
                let shot = try await hands.screenshot()
                return ["content": [["type": "image", "data": shot.data.base64EncodedString(), "mimeType": shot.mime],
                                    ["type": "text", "text": shot.note]], "isError": false]
            case "find_files":
                let query = firstText(str("query"))
                return text(try await hands.findFiles(query: query, kind: str("kind"), place: str("place") ?? (query == nil ? "downloads" : "home"),
                                                      count: int("count") ?? 8))
            case "finder_selection":
                let files = await ScreenContext.finderSelection()
                return text(files.isEmpty ? "Nothing is selected in Finder (or Finder isn't open)." : files.joined(separator: "\n"))
            case "copy_to_clipboard": return text(try hands.copyToClipboard(path: str("path"), text: str("text")))
            case "choose_file":
                guard let path = firstText(str("path")) else { return text("path is required.", error: true) }
                return text(try await hands.chooseFile(path))
            case "save_screenshot":
                return text("Saved: " + (try await hands.saveScreenshot(window: a["window"] as? Bool ?? false)))
            case "sessions":
                let known = (try? await API.sessions()) ?? []
                let byID = Dictionary(known.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
                return text(Peers.table(Peers.live(), sessions: byID, project: str("project")))
            case "wait_for_reply":
                guard let name = firstText(str("name")) else { return text("name is required.", error: true) }
                return text(await Peers.waitUntilIdle(name, seconds: double("seconds") ?? 60))
            case "day":
                return text(try await DayTool.run(action: str("action"), text: str("text"), goal: str("goal")))
            case "project":
                return text(try await ProjectTool.run(project: str("project"), message: str("message")))
            default: return text("Unknown tool \(name).", error: true)
            }
        } catch {
            return text(String(describing: error), error: true)
        }
    }

    private static func reply(_ id: Any?, _ result: [String: Any]) {
        guard let id else { return }
        send(["jsonrpc": "2.0", "id": id, "result": result])
    }

    private static func send(_ message: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(10)
        FileHandle.standardOutput.write(data)
    }
}
