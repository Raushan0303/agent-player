import AppKit
import SwiftUI
import WebKit

/// Vesper's stage: every agent (Claude Code and Codex) as obsidian tiles, the Core's look. Focusing
/// one flows it into a big panel with Vesper's verdict, a diagram of the change and the diff,
/// and Approve / Send back. Voice drives it the same way ("isko check karo", "haan sahi hai").
@MainActor @Observable
final class StageModel {
    struct Decision: Equatable { let id: String; let text: String; let good: Bool }

    var tiles: [StageTile] = []
    var focusedID: String?
    var detail: StageDetail?
    var selectedFile: String?
    var thinking: Set<String> = []
    var decision: Decision?
    var visible = false
    var offline = false

    var focused: StageTile? {
        guard let focusedID else { return nil }
        return tiles.first { $0.id == focusedID } ?? (detail?.tile.id == focusedID ? detail?.tile : nil)
    }

    var focusedDetail: StageDetail? { detail?.tile.id == focusedID ? detail : nil }

    func count(_ states: Set<String>) -> Int { groups.filter { states.contains($0.tile.state ?? "") }.count }

    /// One tile per job: nine identical Codex image runs show as one drop with "9".
    struct Group: Identifiable, Equatable {
        let tile: StageTile
        let count: Int
        var id: String { tile.id }
    }

    var groups: [Group] {
        var order: [String] = []
        var seen: [String: (StageTile, Int)] = [:]
        for tile in tiles {
            let key = [tile.kind, tile.project, tile.state ?? "", String(tile.title.prefix(48))].joined(separator: "|")
            if let found = seen[key] {
                // the focused one stays the face of its group
                seen[key] = (tile.id == focusedID ? tile : found.0, found.1 + 1)
            } else {
                seen[key] = (tile, 1)
                order.append(key)
            }
        }
        return order.compactMap { seen[$0].map { Group(tile: $0.0, count: $0.1) } }
    }

    enum Section: String, CaseIterable {
        case needs = "Needs you", working = "Working", review = "To review", quiet = "Quiet"

        func holds(_ state: String?) -> Bool {
            switch self {
            case .needs: ["needs", "stuck"].contains(state ?? "")
            case .working: ["working", "waiting"].contains(state ?? "")
            case .review: state == "done"
            case .quiet: !["needs", "stuck", "working", "waiting", "done"].contains(state ?? "")
            }
        }
    }
}

enum StageAction {
    case verdict(String), approve(String), redo(String), close
}

@MainActor
final class StageController: NSObject {
    let model = StageModel()
    let diagram = DiagramWeb()
    private var window: StageWindow?
    private var polling: Task<Void, Never>?
    /// Verdicts asked for, by stage id, with when: each is announced once when it lands.
    private var requested: [String: Double] = [:]
    var onVerdictFailure: (String) -> Void = { _ in }
    var onVerdict: (StageTile, Verdict) -> Void = { _, _ in }
    var onAction: (StageAction) -> Void = { _ in }

    /// Keeps the stage above other apps without taking focus (the demo, so a click elsewhere can't bury it).
    var pinned = false
    private var shown: Bool { window?.isVisible == true }
    /// On screen and not buried under another app's window: only then does "isko" mean the stage.
    var isOpen: Bool { shown && window?.occlusionState.contains(.visible) == true }
    var awaitingDecision: Bool { isOpen && model.focusedDetail?.verdict != nil && model.focusedDetail?.reviewed == nil }

    /// What is on screen, for the planner: "isko" means the focused agent.
    var describe: String? {
        guard isOpen else { return nil }
        guard let tile = model.focused else { return "stage open: all agents" }
        var text = "stage open on \(tile.project)'s \(tile.isCodex ? "Codex" : "Claude") session (id=\(tile.id))"
        if model.thinking.contains(tile.id) { text += ", verdict in progress" }
        else if let verdict = model.focusedDetail?.verdict {
            text += ", verdict: \(verdict.verdict)" + (model.focusedDetail?.reviewed == nil ? ", awaiting the user's approve or redo" : ", approved")
        }
        return text
    }

    func show(focus id: String? = nil) {
        if window == nil { window = StageWindow(model: model, controller: self) }
        guard let window else { return }
        if let id { focus(id) }
        else if !shown { model.focusedID = nil }
        window.level = pinned ? .floating : .normal
        if !shown {
            window.place()
            model.visible = false
            window.alphaValue = 1
            window.orderFrontRegardless()
            if !pinned { NSApp.activate(); window.makeKey() }
            withAnimation(.spring(response: 0.62, dampingFraction: 0.8)) { model.visible = true }
        } else {
            // Open but buried under another app: bring it back up.
            window.orderFrontRegardless()
            if !pinned { NSApp.activate(); window.makeKey() }
        }
        startPolling()
        Log.note("stage: shown\(id == nil ? "" : " on one agent")")
    }

    func close() {
        guard let window, shown else { return }
        withAnimation(.spring(response: 0.42, dampingFraction: 0.9)) { model.visible = false }
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(360))
            guard let self, !model.visible else { return }
            window.orderOut(nil)
            if requested.isEmpty { polling?.cancel(); polling = nil }
        }
        Log.note("stage: closed")
    }

    func focus(_ id: String?) {
        guard id != model.focusedID else { return }
        withAnimation(.spring(response: 0.55, dampingFraction: 0.82)) {
            model.focusedID = id
            model.selectedFile = nil
            if model.detail?.tile.id != id { model.detail = nil }
            model.decision = nil
        }
        Task { await refreshDetail() }
    }

    /// Starts the reviewer on one agent and opens it on the stage.
    func requestVerdict(_ id: String) async throws {
        show(focus: id)
        withAnimation(.smooth(duration: 0.35)) { _ = model.thinking.insert(id) }
        requested[id] = Date().timeIntervalSince1970 * 1000 - 2000
        do {
            try await StageAPI.startVerdict(id)
        } catch {
            requested[id] = nil
            withAnimation(.smooth) { _ = model.thinking.remove(id) }
            throw error
        }
        startPolling()
    }

    func decided(_ id: String, text: String, good: Bool) {
        withAnimation(.spring(response: 0.5, dampingFraction: 0.78)) {
            model.decision = .init(id: id, text: text, good: good)
        }
        Task { await refreshDetail() }
    }

    // MARK: Polling (local calls only; nothing here asks a model)

    private func startPolling() {
        guard polling == nil else { return }
        polling = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                guard let self else { return }
                if !shown && requested.isEmpty { polling = nil; return }
                if shown { await refreshList() }
                if shown && model.focusedID != nil && (tick % 3 == 0 || model.thinking.contains(model.focusedID ?? "")) {
                    await refreshDetail()
                }
                await checkRequested()
                tick += 1
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func refreshList() async {
        do {
            let tiles = try await StageAPI.list()
            if tiles != model.tiles {
                withAnimation(.spring(response: 0.5, dampingFraction: 0.86)) { model.tiles = tiles }
            }
            model.offline = false
        } catch {
            model.offline = true
        }
    }

    private func refreshDetail() async {
        guard let id = model.focusedID, let detail = try? await StageAPI.detail(id), model.focusedID == id else { return }
        if detail != model.detail {
            withAnimation(.spring(response: 0.55, dampingFraction: 0.84)) {
                model.detail = detail
                if model.selectedFile == nil || !detail.changes.contains(where: { $0.path == model.selectedFile }) {
                    model.selectedFile = detail.changes.first?.path
                }
                if detail.verdictState != "thinking" { model.thinking.remove(id) }
                else { model.thinking.insert(id) }
            }
        }
    }

    private func checkRequested() async {
        for (id, since) in requested {
            guard let detail = try? await StageAPI.detail(id) else { continue }
            if model.focusedID == id, detail != model.detail {
                withAnimation(.spring(response: 0.55, dampingFraction: 0.84)) { model.detail = detail }
            }
            switch detail.verdictState {
            case "ready" where (detail.verdictAt ?? 0) >= since:
                requested[id] = nil
                withAnimation(.smooth) { _ = model.thinking.remove(id) }
                if let verdict = detail.verdict {
                    Log.note("stage: verdict \(verdict.verdict) with \(verdict.issues.count) issues")
                    onVerdict(detail.tile, verdict)
                } else { onVerdictFailure(id) }
            case "failed":
                requested[id] = nil
                withAnimation(.smooth) { _ = model.thinking.remove(id) }
                onVerdictFailure(id)
                Log.note("stage: verdict failed")
            default: continue
            }
        }
    }
}

// MARK: Window

@MainActor
final class StageWindow: NSWindow {
    private weak var controller: StageController?

    init(model: StageModel, controller: StageController) {
        self.controller = controller
        super.init(contentRect: .zero, styleMask: [.borderless, .fullSizeContentView], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        appearance = NSAppearance(named: .darkAqua)
        isMovableByWindowBackground = true
        collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        animationBehavior = .none
        let host = NSHostingView(rootView: StageView(model: model, controller: controller))
        host.sizingOptions = []
        contentView = host
    }

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    func place() {
        let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let size = CGSize(width: min(1480, area.width * 0.92), height: min(940, area.height * 0.9))
        setFrame(CGRect(x: area.midX - size.width / 2, y: area.midY - size.height / 2, width: size.width, height: size.height).integral,
                 display: true)
    }

    override func cancelOperation(_ sender: Any?) { controller?.onAction(.close) }
    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { controller?.onAction(.close) } else { super.keyDown(with: event) }
    }
}

// MARK: Views

struct StageView: View {
    @Bindable var model: StageModel
    let controller: StageController
    @Namespace private var drops

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        VStack(alignment: .leading, spacing: 18) {
            header
            if model.focusedID == nil { overview } else { focusLayout }
        }
        .padding(26)
        .background {
            ZStack {
                Theme.bg.opacity(0.97)
                StageGrid().opacity(0.55)
            }
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(Theme.line, lineWidth: 0.8))
        .overlay(CornerTicks(color: Theme.teal, length: 10, inset: 8))
        .padding(10)
        .scaleEffect(model.visible ? 1 : 0.9, anchor: .center)
        .opacity(model.visible ? 1 : 0)
        .blur(radius: model.visible ? 0 : 18)
        .environment(\.colorScheme, .dark)
    }

    private var header: some View {
        HStack(spacing: 14) {
            Image(nsImage: Self.mark).frame(width: 30, height: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text("Vesper").font(.jost(24, .light)).foregroundStyle(Theme.text)
                Text(model.offline ? "Agent Player isn’t answering on port 7777" : "Every agent, Claude Code and Codex")
                    .coreLabel(9.5)
            }
            if model.focusedID != nil {
                Button { controller.focus(nil) } label: {
                    Label("All agents", systemImage: "square.grid.2x2")
                }
                .buttonStyle(CoreButtonStyle(primary: false, compact: true))
                .padding(.leading, 10)
                .transition(.scale(scale: 0.6).combined(with: .opacity))
            }
            Spacer()
            counter("Needs you", model.count(["needs", "stuck"]), .needs)
            counter("Working", model.count(["working", "waiting"]), .working)
            counter("To review", model.count(["done"]), .review)
            Button { controller.onAction(.close) } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Theme.muted)
                    .frame(width: 30, height: 30)
                    .overlay(Circle().strokeBorder(Theme.lineStrong, lineWidth: 0.8))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("Close (Esc)")
        }
    }

    private static let mark = OrbGlyph.image(side: 30, color: NSColor(red: 0.18, green: 0.83, blue: 0.75, alpha: 1))

    private func counter(_ label: String, _ value: Int, _ glyph: StateGlyph.Kind) -> some View {
        HStack(spacing: 8) {
            StateGlyph(kind: glyph, size: 6)
            Text("\(value)").font(.mono(13, .medium)).foregroundStyle(Theme.text)
                .monospacedDigit().contentTransition(.numericText())
            Text(label).font(.jost(13, .light)).foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
        .animation(.smooth, value: value)
    }

    private var overview: some View {
        let groups = model.groups
        return ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                ForEach(StageModel.Section.allCases, id: \.self) { section in
                    let members = groups.filter { section.holds($0.tile.state) }
                    if !members.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack(spacing: 9) {
                                StateGlyph(kind: Self.glyph(section), size: 6)
                                Text(section.rawValue).coreLabel(10.5, color: Theme.text)
                                Text("\(members.count)").font(.mono(10.5)).foregroundStyle(Theme.dim)
                            }
                            .padding(.leading, 6)
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 300, maximum: 440), spacing: 14, alignment: .top)], spacing: 14) {
                                ForEach(members) { group in
                                    StageTileView(tile: group.tile, compact: false, selected: false,
                                                  thinking: model.thinking.contains(group.id), count: group.count)
                                        .matchedGeometryEffect(id: group.id, in: drops)
                                        .onTapGesture { controller.focus(group.id) }
                                }
                            }
                        }
                    }
                }
            }
            .padding(4)
            if model.tiles.isEmpty {
                Text(model.offline ? "Start Agent Player to see your agents." : "No agents in the last day and a half.")
                    .font(.jost(15, .light)).foregroundStyle(Theme.muted).frame(maxWidth: .infinity).padding(.top, 80)
            }
        }
        .scrollIndicators(.never)
        .transition(.opacity.combined(with: .scale(scale: 0.98)))
    }

    static func tint(_ section: StageModel.Section) -> Color {
        switch section {
        case .needs: Theme.amber
        case .working: Theme.teal
        case .review: Theme.text
        case .quiet: Theme.dim
        }
    }

    static func glyph(_ section: StageModel.Section) -> StateGlyph.Kind {
        switch section {
        case .needs: .needs
        case .working: .working
        case .review: .review
        case .quiet: .quiet
        }
    }

    private var focusLayout: some View {
        HStack(alignment: .top, spacing: 18) {
            ScrollView {
                LazyVStack(spacing: 10) {
                    ForEach(model.groups) { group in
                        StageTileView(tile: group.tile, compact: true, selected: group.id == model.focusedID,
                                      thinking: model.thinking.contains(group.id), count: group.count)
                            .matchedGeometryEffect(id: group.id, in: drops)
                            .onTapGesture { controller.focus(group.id) }
                    }
                }
                .padding(4)
            }
            .scrollIndicators(.never)
            .frame(width: 310)
            if let tile = model.focused {
                StageDetailView(model: model, tile: tile, controller: controller)
                    .transition(.asymmetric(insertion: .scale(scale: 0.86, anchor: .leading).combined(with: .opacity),
                                            removal: .opacity))
            }
        }
    }
}

/// The dashboard's faint plus marks, every 48 points.
struct StageGrid: View {
    var body: some View {
        Canvas { context, size in
            var path = Path()
            let step: CGFloat = 48, arm: CGFloat = 3
            var y: CGFloat = step / 2
            while y < size.height {
                var x: CGFloat = step / 2
                while x < size.width {
                    path.move(to: CGPoint(x: x - arm, y: y)); path.addLine(to: CGPoint(x: x + arm, y: y))
                    path.move(to: CGPoint(x: x, y: y - arm)); path.addLine(to: CGPoint(x: x, y: y + arm))
                    x += step
                }
                y += step
            }
            context.stroke(path, with: .color(Theme.muted.opacity(0.14)), lineWidth: 0.8)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct StageTileView: View {
    let tile: StageTile
    let compact: Bool
    let selected: Bool
    let thinking: Bool
    var count = 1

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            StageAvatar(tile: tile, size: compact ? 34 : 40)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(tile.project).coreLabel(9.5).lineLimit(1)
                    if count > 1 {
                        Text("×\(count)").font(.mono(10, .medium)).foregroundStyle(Theme.text).monospacedDigit()
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(Theme.lineStrong, lineWidth: 0.8))
                            .help("\(count) runs of the same job")
                    }
                    Spacer(minLength: 4)
                    StageStateChip(tile: tile)
                }
                Text(tile.title).font(.jost(compact ? 14.5 : 16, .regular)).foregroundStyle(Theme.text)
                    .lineLimit(compact ? 1 : 2)
                if let line = tile.line, !compact || selected {
                    Text(line).font(.jost(13, .light)).foregroundStyle(Theme.muted).lineLimit(1)
                }
                if thinking {
                    StageThinking(text: "Vesper is reviewing…").padding(.top, 2)
                } else if let verdict = tile.verdict, verdict.state == "ready", let kind = verdict.verdict {
                    StageVerdictBadge(verdict: kind, small: true).padding(.top, 2)
                }
            }
        }
        .padding(compact ? 12 : 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .background(selected ? Theme.teal.opacity(0.05) : Theme.raised.opacity(0.7),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(selected ? Theme.teal.opacity(0.6) : Theme.line, lineWidth: 0.8))
        .overlay { if selected { CornerTicks(color: Theme.teal, length: 6, inset: 4) } }
    }
}

struct StageAvatar: View {
    let tile: StageTile
    let size: CGFloat

    var body: some View {
        Text(ProjectCode.of(tile.project))
            .font(.mono(size * 0.27, .medium)).foregroundStyle(Theme.body)
            .frame(width: size, height: size)
            .background(Theme.raised, in: RoundedRectangle(cornerRadius: size * 0.18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: size * 0.18, style: .continuous).strokeBorder(Theme.lineStrong, lineWidth: 0.8))
            .overlay(alignment: .bottomTrailing) {
                Image(systemName: tile.isCodex ? "chevron.left.forwardslash.chevron.right" : "sparkle")
                    .font(.system(size: size * 0.2, weight: .bold))
                    .foregroundStyle(tile.isCodex ? Theme.text : Color(red: 0.85, green: 0.47, blue: 0.34))
                    .frame(width: size * 0.42, height: size * 0.42)
                    .background(Theme.bg, in: Circle())
                    .overlay(Circle().strokeBorder(Theme.lineStrong, lineWidth: 0.8))
                    .offset(x: 4, y: 4)
            }
    }
}

struct StageStateChip: View {
    let tile: StageTile
    @State private var pulse = false

    private var tint: Color {
        switch tile.state {
        case "needs", "stuck": Theme.amber
        case "working", "waiting": Theme.teal
        case "done": Theme.text
        case "quiet": Theme.rose
        default: Theme.dim
        }
    }

    private var glyph: StateGlyph.Kind {
        switch tile.state {
        case "needs", "stuck": .needs
        case "working", "waiting": .working
        case "done": .review
        case "quiet": .failed
        default: .quiet
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            StateGlyph(kind: glyph, size: 5.5)
                .scaleEffect(pulse ? 1.35 : 1).opacity(pulse ? 0.55 : 1)
            Text(tile.stateLabel).coreLabel(9, color: tint)
        }
        .onAppear {
            guard tile.state == "working" else { return }
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
        }
    }
}

struct StageVerdictBadge: View {
    let verdict: String
    var small = false

    var tint: Color {
        switch verdict {
        case "good": Theme.tealSoft
        case "needs_work": Theme.amber
        case "wrong": Theme.rose
        case "risky": Theme.amberSoft
        default: Theme.muted
        }
    }

    var icon: String {
        switch verdict {
        case "good": "checkmark.seal.fill"
        case "needs_work": "wrench.adjustable.fill"
        case "wrong": "xmark.octagon.fill"
        case "risky": "exclamationmark.triangle.fill"
        default: "questionmark.circle.fill"
        }
    }

    var label: String {
        switch verdict {
        case "good": "Looks good"
        case "needs_work": "Needs work"
        case "wrong": "Wrong"
        case "risky": "Risky"
        default: "Unclear"
        }
    }

    var body: some View {
        Label(label, systemImage: icon)
            .font(.jost(small ? 12 : 15, .medium))
            .foregroundStyle(tint)
            .padding(.horizontal, small ? 8 : 12).padding(.vertical, small ? 3 : 6)
            .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(tint.opacity(0.45), lineWidth: 0.8))
    }
}

/// A soft liquid shimmer while the reviewer reads.
struct StageThinking: View {
    let text: String
    @State private var phase = false

    var body: some View {
        HStack(spacing: 8) {
            ZStack {
                ForEach(0..<3) { i in
                    Circle().fill(i == 1 ? Theme.text : Theme.teal).frame(width: 5, height: 5)
                        .offset(x: phase ? CGFloat(i - 1) * 7 : 0)
                        .opacity(phase ? 1 : 0.35)
                        .animation(.spring(response: 0.6, dampingFraction: 0.55).repeatForever().delay(Double(i) * 0.12), value: phase)
                }
            }
            .frame(width: 24)
            Text(text).font(.jost(13, .light)).foregroundStyle(Theme.muted)
        }
        .onAppear { phase = true }
    }
}

struct StageDetailView: View {
    @Bindable var model: StageModel
    let tile: StageTile
    let controller: StageController

    private var detail: StageDetail? { model.focusedDetail }
    private var thinking: Bool { model.thinking.contains(tile.id) || detail?.verdictState == "thinking" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    top
                    verdictCard
                    if let diagram = detail?.verdict?.diagram, !diagram.nodes.isEmpty, !thinking {
                        card(title: diagram.title.isEmpty ? "How it fits" : diagram.title, icon: "point.3.connected.trianglepath.dotted") {
                            DiagramView(web: controller.diagram, diagram: diagram).frame(height: 280)
                        }
                        .transition(.scale(scale: 0.94, anchor: .top).combined(with: .opacity))
                    }
                    if let verdict = detail?.verdict, !thinking, !verdict.issues.isEmpty || !verdict.did.isEmpty {
                        card(title: verdict.issues.isEmpty ? "What changed" : "Issues · \(verdict.issues.count)",
                             icon: verdict.issues.isEmpty ? "list.bullet" : "exclamationmark.bubble") {
                            findings(verdict)
                        }
                        .transition(.scale(scale: 0.96, anchor: .top).combined(with: .opacity))
                    }
                    changesCard
                }
                .padding(22)
            }
            .scrollIndicators(.never)
            actionBar
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .obsidian(RoundedRectangle(cornerRadius: 12, style: .continuous), ticks: true, opacity: 0.9)
    }

    private var top: some View {
        HStack(alignment: .top, spacing: 14) {
            StageAvatar(tile: tile, size: 52)
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 9) {
                    Text(tile.project).coreLabel(10, color: Theme.text)
                    Text("·").foregroundStyle(Theme.dim)
                    Text(host).coreLabel(10)
                    StageStateChip(tile: tile)
                }
                Text(tile.title).font(.jost(28, .light)).foregroundStyle(Theme.text).lineLimit(2)
                if let line = tile.line {
                    Text(line).font(.jost(14.5, .light)).foregroundStyle(Theme.muted).lineLimit(2)
                }
            }
            Spacer()
        }
    }

    private var host: String {
        if tile.isCodex { return "Codex" + (tile.model.map { " · \($0)" } ?? "") }
        switch tile.host {
        case "claude-vscode": return "Claude Code · Devin"
        case "claude-desktop": return "Claude app"
        case "cli": return "Claude Code · terminal"
        default: return "Claude Code"
        }
    }

    @ViewBuilder
    private var verdictCard: some View {
        card(title: "Vesper’s verdict", icon: "sparkles") {
            if thinking {
                VStack(alignment: .leading, spacing: 8) {
                    StageThinking(text: "Reading the conversation, the diff and the code…")
                    Text("This takes a minute or two. I’ll say it out loud when it’s ready.")
                        .font(.jost(13, .light)).foregroundStyle(Theme.dim)
                }
                .transition(.opacity)
            } else if let verdict = detail?.verdict {
                verdictBody(verdict).transition(.scale(scale: 0.96, anchor: .top).combined(with: .opacity))
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    if let error = detail?.verdictError {
                        Text("The last review didn’t finish: \(error)").font(.jost(13, .regular)).foregroundStyle(Theme.amber)
                    }
                    HStack(spacing: 12) {
                        Button { controller.onAction(.verdict(tile.id)) } label: {
                            Label("Review this work", systemImage: "eye")
                        }
                        .buttonStyle(CoreButtonStyle())
                        Text("or say “isko check karo”").font(.jost(13, .light)).foregroundStyle(Theme.muted)
                    }
                }
            }
        }
    }

    private func verdictBody(_ verdict: Verdict) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 14) {
            StageVerdictBadge(verdict: verdict.verdict)
            Text(verdict.summary).font(.jost(15, .light)).foregroundStyle(Theme.body).lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    /// Issues first (one line each, the fix under it), then what changed and what was checked.
    private func findings(_ verdict: Verdict) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if !verdict.issues.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(verdict.issues.enumerated()), id: \.offset) { _, issue in
                        HStack(alignment: .top, spacing: 10) {
                            Rectangle().strokeBorder(severity(issue.severity), lineWidth: 1.2)
                                .frame(width: 7, height: 7).rotationEffect(.degrees(45)).padding(.top, 6)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(issue.what).font(.jost(14.5, .regular)).foregroundStyle(Theme.text).lineLimit(2)
                                    .fixedSize(horizontal: false, vertical: true)
                                HStack(alignment: .firstTextBaseline, spacing: 8) {
                                    Text(issue.fix).font(.jost(13.5, .light)).foregroundStyle(Theme.muted).lineLimit(2)
                                    if !issue.where.isEmpty {
                                        Text(issue.where).font(.mono(10.5)).foregroundStyle(Theme.dim).lineLimit(1)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if !verdict.did.isEmpty {
                VStack(alignment: .leading, spacing: 5) {
                    Text("What changed").coreLabel(9.5)
                    ForEach(Array(verdict.did.enumerated()), id: \.offset) { _, item in
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Text("—").foregroundStyle(Theme.dim)
                            Text(item.what).font(.jost(13.5, .light)).foregroundStyle(Theme.body).lineLimit(1)
                            if !item.where.isEmpty {
                                Text(item.where).font(.mono(10.5)).foregroundStyle(Theme.dim).lineLimit(1)
                            }
                        }
                    }
                }
            }
            if !verdict.verified.isEmpty || !verdict.unverified.isEmpty {
                FlowChips(items: verdict.verified.map { ($0, true) } + verdict.unverified.map { ($0, false) })
            }
        }
    }

    private func severity(_ level: String) -> Color {
        switch level {
        case "high": Theme.rose
        case "medium": Theme.amber
        default: Theme.amberSoft.opacity(0.8)
        }
    }

    @ViewBuilder
    private var changesCard: some View {
        let changes = detail?.changes ?? []
        card(title: changes.isEmpty ? "Changes" : "Changes · \(changes.count) file\(changes.count == 1 ? "" : "s")",
             icon: "plusminus") {
            if detail == nil {
                StageThinking(text: "Loading…")
            } else if changes.isEmpty {
                Text("No file changes found for this session.").font(.jost(13.5, .light)).foregroundStyle(Theme.muted)
            } else {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(changes.prefix(24)) { change in
                            Button { withAnimation(.smooth(duration: 0.3)) { model.selectedFile = change.path } } label: {
                                HStack(spacing: 6) {
                                    Text(change.name).font(.mono(11, change.path == model.selectedFile ? .medium : .regular))
                                        .foregroundStyle(change.path == model.selectedFile ? Theme.text : Theme.body)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if change.added > 0 { Text("+\(change.added)").foregroundStyle(Theme.tealSoft) }
                                    if change.removed > 0 { Text("−\(change.removed)").foregroundStyle(Theme.rose) }
                                }
                                .font(.mono(10.5))
                                .padding(.horizontal, 10).padding(.vertical, 6)
                                .background(change.path == model.selectedFile ? Theme.teal.opacity(0.07) : .clear,
                                            in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .strokeBorder(change.path == model.selectedFile ? Theme.teal.opacity(0.4) : .clear, lineWidth: 0.8))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .frame(width: 230)
                    if let change = changes.first(where: { $0.path == model.selectedFile }) ?? changes.first {
                        DiffView(change: change).frame(height: 320)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var actionBar: some View {
        if let decision = model.decision, decision.id == tile.id {
            HStack(spacing: 10) {
                Image(systemName: decision.good ? "checkmark.circle" : "arrow.uturn.backward.circle")
                    .foregroundStyle(decision.good ? Theme.tealSoft : Theme.amber)
                Text(decision.text).font(.jost(14.5, .regular)).foregroundStyle(Theme.text)
                Spacer()
            }
            .padding(.horizontal, 22).padding(.vertical, 16)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        } else if detail?.verdict != nil, !thinking {
            HStack(spacing: 12) {
                Button { controller.onAction(.approve(tile.id)) } label: {
                    Label("Approve", systemImage: "checkmark").padding(.horizontal, 6)
                }
                .buttonStyle(CoreButtonStyle())
                Button { controller.onAction(.redo(tile.id)) } label: {
                    Label("Send back", systemImage: "arrow.uturn.backward")
                }
                .buttonStyle(CoreButtonStyle(primary: false))
                Button { controller.onAction(.verdict(tile.id)) } label: {
                    Label("Review again", systemImage: "arrow.clockwise")
                }
                .buttonStyle(CoreButtonStyle(primary: false, compact: true))
                Spacer()
                Text("Say “haan sahi hai” or “nahi, phir se karo”").font(.jost(13, .light)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 22).padding(.vertical, 14)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private func card<Content: View>(title: String, icon: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(title, systemImage: icon).coreLabel(10)
            content()
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.fill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
    }
}

struct FlowChips: View {
    let items: [(String, Bool)]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                Label(item.0, systemImage: item.1 ? "checkmark.seal" : "questionmark.circle")
                    .font(.jost(13, .regular)).lineLimit(1)
                    .foregroundStyle(item.1 ? Theme.tealSoft : Theme.amber)
                    .padding(.horizontal, 10).padding(.vertical, 5)
                    .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder((item.1 ? Theme.tealSoft : Theme.amber).opacity(0.4), lineWidth: 0.8))
            }
        }
    }
}

struct DiffView: View {
    let change: FileChange

    var body: some View {
        let lines = (change.patch ?? change.note ?? "").split(separator: "\n", omittingEmptySubsequences: false).prefix(1500)
        ScrollView([.vertical, .horizontal]) {
            LazyVStack(alignment: .leading, spacing: 0) {
                Text("\(change.repo.map { $0 + "/" } ?? "")\(change.rel)  ·  \(change.state)")
                    .font(.mono(10.5, .medium)).foregroundStyle(Theme.muted)
                    .padding(.bottom, 6)
                if lines.isEmpty || (lines.count == 1 && lines[0].isEmpty) {
                    Text(change.state == "committed" ? "Already committed." : "No diff to show.")
                        .font(.jost(13, .light)).foregroundStyle(Theme.muted)
                }
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line.isEmpty ? " " : String(line))
                        .font(.mono(11))
                        .foregroundStyle(color(line))
                        .padding(.horizontal, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(background(line))
                }
            }
            .padding(10)
            .textSelection(.enabled)
        }
        .background(Theme.bg.opacity(0.8), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
        .id(change.path)
        .transition(.opacity)
    }

    private func color(_ line: Substring) -> Color {
        if line.hasPrefix("+++") || line.hasPrefix("---") { return Theme.muted }
        if line.hasPrefix("+") { return Theme.tealSoft }
        if line.hasPrefix("-") { return Theme.rose }
        if line.hasPrefix("@@") { return Theme.dim }
        return Theme.body.opacity(0.85)
    }

    private func background(_ line: Substring) -> Color {
        if line.hasPrefix("+++") || line.hasPrefix("---") { return .clear }
        if line.hasPrefix("+") { return Theme.teal.opacity(0.07) }
        if line.hasPrefix("-") { return Theme.rose.opacity(0.07) }
        return .clear
    }
}

// MARK: The Excalidraw canvas (web, transparent, behind glass)

@MainActor
final class DiagramWeb: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private(set) lazy var view: WKWebView = {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(self, name: "stage")
        let web = WKWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        web.navigationDelegate = self
        if let url = URL(string: "http://127.0.0.1:7777/stage/diagram") {
            web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
        return web
    }()
    private var ready = false
    private var pending: Verdict.Diagram?
    private var drawn: Verdict.Diagram?

    func draw(_ diagram: Verdict.Diagram) {
        guard diagram != drawn else { return }
        guard ready else { pending = diagram; return }
        guard let data = try? JSONEncoder().encode(diagram), let json = String(data: data, encoding: .utf8) else { return }
        drawn = diagram
        view.evaluateJavaScript("window.drawDiagram(\(json))", completionHandler: nil)
    }

    // WebKit delivers script messages on the main actor.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let engine = ((message.body as? [String: Any])?["engine"] as? String) ?? "?"
        Log.note("stage: diagram ready (\(engine))")
        ready = true
        if let pending { self.pending = nil; draw(pending) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        // Only the diagram page itself; its scripts load from esm.sh as subresources.
        guard let url = action.request.url, url.host == "127.0.0.1", url.port == 7777, url.path == "/stage/diagram" else {
            return .cancel
        }
        return .allow
    }
}

struct DiagramView: NSViewRepresentable {
    let web: DiagramWeb
    let diagram: Verdict.Diagram

    func makeNSView(context: Context) -> WKWebView {
        let view = web.view
        view.removeFromSuperview()
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        web.draw(diagram)
    }
}
