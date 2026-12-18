import SwiftUI

/// The ordered array is also the identity map for the glass. A promoted item
/// moves to the front of the same ForEach, including when picked from overflow.
struct WorkLayer: View {
    let state: OrbState
    let work: BackgroundWork
    let relay: CardRelay
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        GeometryReader { proxy in
            let queue = state.card?.mode == .queue && work.openID == nil
            let order = work.order(queue: queue)
            ScrollView {
                VStack(alignment: .trailing, spacing: 9) {
                    if let card = state.card, queue {
                        VStack(alignment: .leading, spacing: 14) {
                            CardQueue(card: card, relay: relay)
                            CardFooter(card: card, relay: relay)
                        }
                        .padding(19).frame(width: CardView.width)
                        .obsidian(RoundedRectangle(cornerRadius: WorkPose.cornerRadius, style: .continuous),
                                  tint: Theme.amber, ticks: true)
                        .modifier(WorkRegion(id: "queue", relay: relay))
                    }
                    ForEach(order.visible) { item in
                        let slot = work.cards.firstIndex(of: item.id)
                        let level: WorkLevel = work.openID == item.id ? .panel : slot == nil ? .chip : .card
                        WorkSurface(item: item, level: level, slot: min(1, slot ?? 0),
                                    maxHeight: floor(proxy.size.height * 0.7), card: item.kind == .need ? state.card : nil,
                                    relay: relay)
                            .zIndex(level == .panel ? 3 : slot.map { 2 - Double($0) } ?? 0)
                            .transition(.asymmetric(insertion: .identity, removal: reduced ? .opacity :
                                .modifier(active: WorkDissolve(progress: 1), identity: WorkDissolve(progress: 0))))
                    }
                    if !order.hidden.isEmpty {
                        Menu {
                            ForEach(order.hidden) { item in
                                Button { relay.open(item.id) } label: {
                                    Label("\(item.project) · \(item.status)", systemImage: item.icon)
                                }
                            }
                        } label: {
                            Text("+\(order.hidden.count)").font(.mono(11.5, .medium)).foregroundStyle(Theme.text)
                                .padding(.horizontal, 13).frame(height: 30)
                                .obsidian(RoundedRectangle(cornerRadius: 9, style: .continuous))
                        }
                        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                        .modifier(WorkRegion(id: "more", relay: relay))
                        .accessibilityLabel("Show \(order.hidden.count) more tasks")
                    }
                }
                .animation(.linear(duration: reduced ? CardMotion.reducedDuration : WorkMotion.dissolve.duration()),
                           value: order.visible.map(\.id))
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.top, 12).padding(.trailing, 16).padding(.bottom, 16)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
        }
        .coordinateSpace(name: "work")
    }
}

private struct WorkRegion: ViewModifier {
    let id: String
    let relay: CardRelay
    var offset: CGSize = .zero

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self, of: { [offset] in
                $0.frame(in: .named("work")).offsetBy(dx: offset.width, dy: offset.height)
            }) { relay.hitRegion(id, $0) }
            .onDisappear { relay.hitRegion(id, nil) }
    }
}

private struct WorkSurface: View {
    let item: WorkItem
    let level: WorkLevel
    let slot: Int
    let maxHeight: CGFloat
    let card: VesperCard?
    let relay: CardRelay
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dissolving) private var exitProgress
    @State private var measured: CGFloat = 170
    @State private var previous: WorkLevel?
    @State private var flight: Flight?
    @State private var previousCard: VesperCard?
    @State private var wasPanel = false

    private struct Flight {
        let motion: WorkMotion
        let start: Date
        let origin: WorkPose
        let slot: Int
        let reduced: Bool

        var duration: Double { reduced ? CardMotion.reducedDuration : motion.duration(slot: slot) }
        func sample(_ date: Date, end: WorkPose) -> WorkPose {
            motion.sample(date.timeIntervalSince(start), from: origin, to: motion == .birth ? WorkPose() : end,
                          slot: slot, reduced: reduced)
        }
    }

    /// An answer is a big card: at least half the screen tall when open.
    private var height: Double {
        let floor = item.kind == .answer && level == .panel ? maxHeight * 0.72 : 0
        return min(maxHeight, max(measured, floor))
    }
    private var end: WorkPose { .rest(level, height: height) }
    private var panel: Bool { level == .panel || (level == .chip && wasPanel) }
    private var followBottom: Bool {
        item.kind == .computer || (item.kind == .need && card?.sending?.need.id == item.source)
    }

    var body: some View {
        // Only the short, finite phases need a clock. A settled chip's light
        // and a live step are independent compositor transforms.
        let content = detail
        let label = WorkLabel(item: item, relay: relay)
        let light = !relay.paused && !reduced && item.phase == .cooking && level == .chip
        TimelineView(.animation(paused: flight == nil || relay.paused)) { clock in
            let rest = WorkPose.rest(previous ?? .chip, height: height)
            let sample = flight?.sample(clock.date, end: rest) ?? (previous == nil
                ? WorkMotion.birth.sample(0, from: rest, to: rest, reduced: reduced) : rest)
            let pose = exitProgress > 0 ? WorkMotion.dissolve.sample(exitProgress * WorkMotion.dissolve.duration(),
                                                                    from: sample, to: WorkPose()) : sample
            WorkGlass(pose: pose, light: light, preview: false,
                      tint: item.phase == .needsYou ? Theme.amber : nil, label: label, detail: content)
                .modifier(WorkRegion(id: item.id, relay: relay, offset: CGSize(width: pose.x, height: pose.y)))
        }
        .onChange(of: card, initial: true) { _, value in
            if level != .chip { previousCard = value }
        }
        .task(id: level) {
            let old = previous
            let origin = flight?.sample(.now, end: .rest(old ?? .chip, height: height))
                ?? .rest(old ?? .chip, height: height)
            let motion: WorkMotion = switch level {
            case .panel: old == .card ? .widen : .expand
            case .card: old == .panel ? .widen : .fall
            case .chip: old == nil ? .birth : old == .panel ? .collapse : .fold
            }
            previous = level
            if level != .chip {
                wasPanel = level == .panel
                previousCard = card
            }
            if old == nil && level != .chip && !reduced {
                // A directly focused need may have skipped the coalescing interval.
                // Give it the same light origin as a chip already on screen.
                await animate(.birth, from: origin)
                guard !Task.isCancelled else { return }
            }
            await animate(motion, from: origin)
            if !Task.isCancelled && level == .chip { previousCard = nil; wasPanel = false }
        }
        .task(id: item.phase) {
            guard item.phase == .done && level == .chip && !reduced else { return }
            if let flight {
                let remaining = max(0, flight.duration + flight.start.timeIntervalSinceNow)
                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
            }
            if previous == .chip { await animate(.glow, from: end) }
        }
    }

    private func animate(_ motion: WorkMotion, from pose: WorkPose) async {
        let next = Flight(motion: motion, start: .now, origin: pose, slot: slot, reduced: reduced)
        flight = next
        // An interrupted glow can be cancelled by a retry without a level
        // change. Stop that clock too, unless another motion has taken over.
        defer { if flight?.start == next.start { flight = nil } }
        try? await Task.sleep(for: .seconds(next.duration))
    }

    @ViewBuilder private var detail: some View {
        if level != .chip || previous == .card || previous == .panel || flight?.motion == .fold || flight?.motion == .collapse {
            ScrollView {
                WorkDetail(item: item, panel: panel, card: level == .chip ? previousCard : card, relay: relay, slot: slot,
                           arrival: previous == nil || flight?.motion == .birth ? WorkMotion.birth.duration() : 0)
                    .onGeometryChange(for: CGFloat.self, of: { ceil($0.size.height) }) { size in
                        if flight == nil && previous != nil && !reduced {
                            withAnimation(.smooth(duration: 0.26)) { measured = size }
                        } else { measured = size }
                    }
            }
            .defaultScrollAnchor(followBottom ? .bottom : .top, for: .initialOffset)
            .defaultScrollAnchor(followBottom ? .bottom : .top, for: .sizeChanges)
            .scrollBounceBehavior(.basedOnSize)
            .frame(width: panel ? WorkPose.panelWidth : CardView.width, height: height)
        }
    }
}
