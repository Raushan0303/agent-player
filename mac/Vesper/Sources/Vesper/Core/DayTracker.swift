import AppKit
import ApplicationServices
import IOKit.pwr_mgt

/// The day as it was spent, for Vesper Core's Day view: which app and page were in front (a look
/// every 15 seconds while you are at the Mac) and which browser tabs are open. It is written to
/// ~/Library/Application Support/Vesper/day/<date>.json, readable only by you; Agent Player reads it
/// there and sorts it under the day's goals. Nothing else leaves the Mac. WhatsApp and Telegram,
/// their pages and private windows count as time under the app's name and nothing more: no title,
/// no page, no tab. Off with `defaults write in.vesper.mac dayTracking -bool false`.
@MainActor
final class DayTracker {
    static let shared = DayTracker()

    /// Seconds between looks; the quiet after which you count as away, unless the front app keeps
    /// the display awake (a video playing), for at most half an hour.
    nonisolated static let step: Double = 15
    nonisolated static let awayAfter: Double = 150
    nonisolated static let watchingFor: Double = 1800
    private static let tabsEvery: Double = 90
    private static let saveEvery: Double = 60
    private static let keepDays: Double = 45
    /// Browsers whose AppleScript names the active tab and says whether a window is incognito.
    nonisolated static let chromes: Set<String> = [
        "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.canary", "com.brave.Browser",
        "com.microsoft.edgemac", "com.vivaldi.Vivaldi", "org.chromium.Chromium",
    ]

    /// One look at the front of the screen.
    struct Sample: Equatable, Sendable {
        var app: String
        var bundle: String
        var site = ""
        var title = ""
        var hidden = false
        var key: String { "\(bundle)|\(site)|\(title)" }
    }

    struct Item: Codable, Equatable, Sendable {
        var app: String
        var bundle: String
        var site: String
        var title: String
        var secs: Double
        var first: Double
        var last: Double
        var hidden: Bool?
        var key: String { "\(bundle)|\(site)|\(title)" }
    }

    struct Tab: Codable, Equatable, Sendable {
        var browser: String
        var bundle: String
        var window: Int
        var active: Bool
        var title: String
        var site: String
        var url: String
    }

    struct Tabs: Codable, Equatable, Sendable {
        var at: Double
        var list: [Tab]
    }

    /// What is in front now: an item, or -1 while you are away.
    struct Now: Codable, Equatable, Sendable {
        var item: Int
        var at: Double
        var away: Bool
    }

    struct Day: Codable, Equatable, Sendable {
        static let maxItems = 900
        static let maxSpans = 6000

        var v = 1
        var date: String
        var updated: Double = 0
        var step: Double = DayTracker.step
        var active: Double = 0
        var items: [Item] = []
        /// [from, to, item]: what was in front, in order. A gap is time away or asleep.
        var spans: [[Double]] = []
        var tabs: Tabs?
        var now: Now?
        private var keys: [String: Int] = [:]
        private var previous: Int?
        private var previousAt: Double = 0

        enum CodingKeys: String, CodingKey { case v, date, updated, step, active, items, spans, tabs, now }

        init(date: String) { self.date = date }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            v = try c.decode(Int.self, forKey: .v)
            date = try c.decode(String.self, forKey: .date)
            updated = try c.decodeIfPresent(Double.self, forKey: .updated) ?? 0
            step = try c.decodeIfPresent(Double.self, forKey: .step) ?? DayTracker.step
            active = try c.decodeIfPresent(Double.self, forKey: .active) ?? 0
            items = try c.decodeIfPresent([Item].self, forKey: .items) ?? []
            spans = try c.decodeIfPresent([[Double]].self, forKey: .spans) ?? []
            tabs = try c.decodeIfPresent(Tabs.self, forKey: .tabs)
            now = try c.decodeIfPresent(Now.self, forKey: .now)
            for (i, item) in items.enumerated() { keys[item.key] = i }
        }

        /// A look: the time since the last one counts for what was in front then (at most a step
        /// and a half: a longer gap was time away or asleep), and the new one is what's in front now.
        @discardableResult
        mutating func note(_ sample: Sample, at time: Double) -> Int {
            credit(until: time)
            let i = slot(sample, at: time)
            items[i].last = time
            previous = i
            previousAt = time
            now = Now(item: i, at: time, away: false)
            return i
        }

        /// You stepped away (or the screen locked): nothing counts until the next look.
        mutating func away(at time: Double) {
            previous = nil
            now = Now(item: -1, at: time, away: true)
        }

        private mutating func credit(until time: Double) {
            guard let i = previous, i < items.count else { return }
            let gap = min(time - previousAt, step * 1.5)
            guard gap > 0 else { return }
            items[i].secs += gap
            active += gap
            let end = previousAt + gap
            if var last = spans.last, last.count == 3, Int(last[2]) == i, last[1] >= previousAt - 1 {
                last[1] = end
                spans[spans.count - 1] = last
            } else {
                spans.append([previousAt, end, Double(i)])
                if spans.count > Self.maxSpans { spans.removeFirst(spans.count - Self.maxSpans) }
            }
        }

        /// The row for a look. Past the cap, a new page shares its site's (or app's) row.
        private mutating func slot(_ sample: Sample, at time: Double) -> Int {
            var sample = sample
            if keys[sample.key] == nil, items.count >= Self.maxItems { sample.title = "" }
            if let i = keys[sample.key] { return i }
            items.append(Item(app: sample.app, bundle: sample.bundle, site: sample.site, title: sample.title,
                              secs: 0, first: time, last: time, hidden: sample.hidden ? true : nil))
            keys[sample.key] = items.count - 1
            return items.count - 1
        }
    }

    private(set) var day: Day
    private var timer: Timer?
    private var busy = false
    private var dirty = false
    private var savedAt: Double = 0
    private var tabsAt: Double = 0
    private var quit: NSObjectProtocol?
    /// The copy of each Chromium browser last seen in front: its tabs are yours, not a test copy's.
    private var browserFront: [String: pid_t] = [:]

    private init() {
        day = Day(date: Self.dateKey(Date()))
    }

    // MARK: Running

    func start() {
        guard timer == nil, UserDefaults.standard.object(forKey: "dayTracking") as? Bool ?? true else { return }
        load(Self.dateKey(Date()))
        prune()
        let timer = Timer(timeInterval: Self.step, repeats: true) { _ in
            Task { @MainActor in await DayTracker.shared.tick() }
        }
        timer.tolerance = 1.5
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        quit = NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { DayTracker.shared.save() }
        }
        Task { await tick() }
        Log.note("day: tracking on (\(day.items.count) places so far today)")
    }

    func tick() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let time = Date().timeIntervalSince1970
        let date = Self.dateKey(Date(timeIntervalSince1970: time))
        if date != day.date {
            save()
            load(date)
        }
        let front = NSWorkspace.shared.frontmostApplication
        if let front, !Self.away(front: front) {
            day.note(await read(front), at: time)
        } else {
            day.away(at: time)
        }
        dirty = true
        if time - tabsAt >= Self.tabsEvery {
            tabsAt = time
            if let tabs = await openTabs(at: time) { day.tabs = tabs }
        }
        if time - savedAt >= Self.saveEvery { save() }
    }

    func save() {
        guard dirty else { return }
        day.updated = Date().timeIntervalSince1970
        let manager = FileManager.default
        do {
            try manager.createDirectory(at: Self.folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let file = Self.folder.appendingPathComponent(day.date + ".json")
            try JSONEncoder().encode(day).write(to: file, options: .atomic)
            try? manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            dirty = false
            savedAt = day.updated
        } catch {
            Log.note("day: couldn’t save the day (\(error.localizedDescription))")
        }
    }

    private func load(_ date: String) {
        let file = Self.folder.appendingPathComponent(date + ".json")
        if let data = try? Data(contentsOf: file), let saved = try? JSONDecoder().decode(Day.self, from: data),
           saved.date == date, saved.v == 1 {
            day = saved
        } else {
            day = Day(date: date)
        }
        dirty = false
    }

    private func prune() {
        let manager = FileManager.default
        let cutoff = Date().addingTimeInterval(-Self.keepDays * 86400)
        for file in (try? manager.contentsOfDirectory(at: Self.folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            guard file.pathExtension == "json" else { continue }
            let date = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantFuture
            if date < cutoff { try? manager.removeItem(at: file) }
        }
    }

    nonisolated static var folder: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Vesper/day", isDirectory: true)
    }

    /// A day starts at 4 in the morning: a late night belongs to the day it began in.
    nonisolated static func dateKey(_ date: Date) -> String {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.calendar = Calendar(identifier: .gregorian)
        format.timeZone = .current
        format.dateFormat = "yyyy-MM-dd"
        return format.string(from: date.addingTimeInterval(-4 * 3600))
    }

    // MARK: Looking

    private func read(_ front: NSRunningApplication) async -> Sample {
        let bundle = front.bundleIdentifier ?? ""
        let name = front.localizedName ?? bundle
        var sample = Sample(app: name, bundle: bundle)
        if Dictation.blockedApp(bundle: bundle, name: name) {
            sample.hidden = true
            return sample
        }
        let pid = front.processIdentifier
        if pid == ProcessInfo.processInfo.processIdentifier {
            sample.title = Self.tidy(NSApp.keyWindow?.title ?? NSApp.mainWindow?.title ?? "", app: name)
            return sample
        }
        if Self.chromes.contains(bundle) {
            browserFront[bundle] = pid
            // The browser itself says whether the window is incognito. Without an answer (no
            // permission yet, or busy) only the app's name is kept.
            guard let tab = await Self.activeTab(pid: pid), !tab.incognito else {
                sample.hidden = true
                return sample
            }
            sample.site = Self.host(tab.url)
            sample.title = Self.tidy(tab.title, app: name)
        } else {
            ScreenContext.askTree(pid: pid, bundle: bundle)
            let browser = ScreenContext.browsers.contains(bundle)
            let seen = await Task.detached(priority: .utility) {
                ScreenContext.Reader.frontWindow(pid: pid, browser: browser)
            }.value
            sample.title = Self.tidy(seen.title ?? "", app: name)
            if let address = seen.address { sample.site = Self.site(of: address) }
        }
        if Safety.blocked(host: sample.site) || Guard.mentionsBlockedApp(sample.title + " " + sample.site) {
            sample.site = ""
            sample.title = ""
            sample.hidden = true
        }
        return sample
    }

    /// Away: the screen locked or asleep, or no input for a while unless the front app keeps the
    /// display awake (a video playing), and never longer than half an hour.
    static func away(front: NSRunningApplication) -> Bool {
        if screenLocked() || CGDisplayIsAsleep(CGMainDisplayID()) != 0 { return true }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        if idle < awayAfter { return false }
        return !(idle < watchingFor && keepsDisplayAwake(front))
    }

    nonisolated static func screenLocked() -> Bool {
        guard let info = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (info["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
    }

    /// Whether the front app, or one of its helper processes, holds the display awake.
    static func keepsDisplayAwake(_ app: NSRunningApplication) -> Bool {
        var raw: Unmanaged<CFDictionary>?
        guard IOPMCopyAssertionsByProcess(&raw) == kIOReturnSuccess,
              let all = raw?.takeRetainedValue() as? [NSNumber: [[String: Any]]] else { return false }
        let bundle = app.bundleIdentifier ?? "\u{0}"
        for (owner, list) in all {
            let display = list.contains {
                let type = $0["AssertType"] as? String ?? ""
                return type == "PreventUserIdleDisplaySleep" || type == "NoDisplaySleepAssertion"
            }
            guard display else { continue }
            if owner.int32Value == app.processIdentifier { return true }
            if NSRunningApplication(processIdentifier: owner.int32Value)?.bundleIdentifier?.hasPrefix(bundle) == true { return true }
        }
        return false
    }

    struct ActiveTab: Equatable, Sendable {
        var incognito: Bool
        var url: String
        var title: String
    }

    /// The front window's active tab in this copy of the browser.
    static func activeTab(pid: pid_t) async -> ActiveTab? {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                let front = BrowserEvents.frontTab(pid: pid)
                continuation.resume(returning: front.map { ActiveTab(incognito: $0.incognito, url: $0.url, title: $0.title) })
            }
        }
    }

    /// Every open tab in one copy of each running Chromium browser (the one last in front, else
    /// the oldest), incognito windows left out. Nil when none answered (no permission yet): the
    /// last list stays rather than say none are open.
    func openTabs(at time: Double) async -> Tabs? {
        var targets: [(pid: pid_t, name: String, bundle: String)] = []
        for bundle in Self.chromes.sorted() {
            let copies = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).filter { !$0.isTerminated }
            guard let pick = copies.first(where: { $0.processIdentifier == browserFront[bundle] })
                    ?? copies.min(by: { ($0.launchDate ?? .distantFuture, $0.processIdentifier) < ($1.launchDate ?? .distantFuture, $1.processIdentifier) })
            else { continue }
            targets.append((pick.processIdentifier, pick.localizedName ?? bundle, bundle))
        }
        guard !targets.isEmpty else { return Tabs(at: time, list: []) }
        let asked = targets
        let list: [Tab]? = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .utility).async {
                var list: [Tab] = []
                var answered = false
                for target in asked {
                    guard let windows = BrowserEvents.windows(pid: target.pid) else { continue }
                    answered = true
                    list += Self.assemble(windows, browser: target.name, bundle: target.bundle)
                }
                continuation.resume(returning: answered ? Array(list.prefix(400)) : nil)
            }
        }
        return list.map { Tabs(at: time, list: $0) }
    }

    /// A browser's windows as tabs: incognito windows left out, no queries, nothing of WhatsApp or Telegram.
    nonisolated static func assemble(_ windows: [BrowserEvents.Window], browser: String, bundle: String) -> [Tab] {
        var out: [Tab] = []
        for (w, window) in windows.enumerated() where !window.incognito {
            for (i, raw) in window.urls.enumerated() {
                let title = tidy(i < window.titles.count ? window.titles[i] : "", app: browser)
                let url = cleanURL(raw), site = host(raw)
                if Safety.blocked(host: site) || Guard.mentionsBlockedApp(title + " " + url) { continue }
                out.append(Tab(browser: browser, bundle: bundle, window: w + 1, active: i + 1 == window.active, title: title, site: site, url: url))
            }
        }
        return out
    }

    // MARK: Words

    /// A window's title as a place: no unread count in front, no unsaved mark, no app name behind.
    nonisolated static func tidy(_ raw: String, app: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let count = text.range(of: #"^\(\d+\+?\)\s*"#, options: .regularExpression) { text.removeSubrange(count) }
        if let mark = text.range(of: #"^[●•◦]\s*"#, options: .regularExpression) { text.removeSubrange(mark) }
        for separator in [" - ", " — ", " – "] where !app.isEmpty && text.hasSuffix(separator + app) {
            text = String(text.dropLast(separator.count + app.count))
        }
        return ScreenContext.Reader.clip(text.trimmingCharacters(in: .whitespaces), 140)
    }

    /// The site of an address from the accessibility tree ("host:port/path?…", or a file's path).
    nonisolated static func site(of address: String) -> String {
        if address.hasPrefix("/") { return "file" }
        var host = String(address.prefix { $0 != "/" && $0 != "?" })
        if let colon = host.firstIndex(of: ":") { host = String(host[..<colon]) }
        host = host.lowercased()
        if host.hasPrefix("www.") { host.removeFirst(4) }
        return host
    }

    nonisolated static func host(_ url: String) -> String {
        guard let parsed = URL(string: url) else { return "" }
        if parsed.isFileURL { return "file" }
        var host = (parsed.host ?? parsed.scheme ?? "").lowercased()
        if host.hasPrefix("www.") { host.removeFirst(4) }
        return host
    }

    /// An address without its query, fragment or login: those can hold tokens.
    nonisolated static func cleanURL(_ raw: String) -> String {
        guard var parts = URLComponents(string: raw) else { return "" }
        parts.query = nil
        parts.fragment = nil
        parts.user = nil
        parts.password = nil
        return ScreenContext.Reader.clip(parts.string ?? "", 300)
    }
}
