import SwiftUI

enum CardAction {
    case review(NeedCard, URL), dependencies, open(String), focus(NeedCard), choose(NeedCard, String), cancel, close
}

@MainActor
final class CardRelay {
    var handle: (CardAction) -> Void = { _ in }
}

/// The card's ink on plum glass: cream text, amber for what needs you.
private enum Ink {
    static let primary = Theme.cream
    static let body = Theme.cream.opacity(0.86)
    static let muted = Theme.cream.opacity(0.6)
    static let amber = Color(red: 1.0, green: 0.79, blue: 0.5)
    static let amberFill = Color(red: 0.94, green: 0.58, blue: 0.15).opacity(0.24)
    static let fill = Color.white.opacity(0.075)
    static let stroke = Color.white.opacity(0.16)
    static let mint = Color(red: 0.58, green: 0.9, blue: 0.74)
}

/// The top-right card, where macOS shows notifications. Same language as the
/// dashboard: plum Liquid Glass, cream ink, an amber tag, glass option chips.
struct CardView: View {
    /// ImageRenderer can't draw Liquid Glass, so snapshots fall back to a plum fill.
    nonisolated(unsafe) static var snapshotting = false

    static let width: CGFloat = 364
    static let margin: CGFloat = 14 // room for the shadow inside the panel

    let state: OrbState
    let relay: CardRelay

    var body: some View {
        Group {
            if let card = state.card {
                content(card)
                    .padding(Self.margin)
            } else {
                Color.clear.frame(width: Self.width + Self.margin * 2, height: 1)
            }
        }
        .environment(\.colorScheme, .dark)
    }

    private func content(_ card: VesperCard) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            switch card.mode {
            case .peek:
                peek(card)
            case .queue:
                HStack {
                    Text(card.title).font(.system(size: 16, weight: .semibold)).foregroundStyle(Ink.primary)
                    Spacer()
                    closeButton
                }
                ForEach(Array(card.needs.enumerated()), id: \.element.id) { index, need in
                    queueRow(index, need)
                }
            case .overview:
                if let need = card.needs.first { overview(need, expanded: card.expanded) }
            }
            footer(card)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, card.mode == .peek ? 14 : 16)
        .frame(width: card.mode == .peek ? Self.width - 30 : Self.width, alignment: .leading)
        .background { glass }
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous)
            .strokeBorder(LinearGradient(colors: [.white.opacity(0.42), .white.opacity(0.08)],
                                         startPoint: .top, endPoint: .bottom), lineWidth: 1))
        .shadow(color: Color(red: 0.114, green: 0.059, blue: 0.149).opacity(0.34), radius: 18, y: 10)
        .animation(.smooth(duration: 0.3), value: card)
    }

    @ViewBuilder
    private var glass: some View {
        let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)
        if Self.snapshotting {
            shape.fill(LinearGradient(colors: [Color(red: 0.33, green: 0.24, blue: 0.4), Color(red: 0.22, green: 0.15, blue: 0.29)],
                                      startPoint: .topLeading, endPoint: .bottomTrailing))
        } else {
            ZStack {
                Color.clear.glassEffect(.regular.tint(Theme.ink.opacity(0.6)), in: shape)
                shape.fill(LinearGradient(colors: [Color(red: 0.36, green: 0.24, blue: 0.45).opacity(0.42),
                                                   Color(red: 0.19, green: 0.125, blue: 0.24).opacity(0.5)],
                                          startPoint: .topLeading, endPoint: .bottomTrailing))
            }
        }
    }

    private var closeButton: some View {
        Button { relay.handle(.close) } label: {
            Image(systemName: "xmark").font(.system(size: 10.5, weight: .bold))
                .foregroundStyle(Ink.muted).frame(width: 22, height: 22)
                .background(Ink.fill, in: Circle())
        }
        .buttonStyle(.plain)
        .help("Close")
    }

    /// The slide-in: one glance at what needs you, without opening anything.
    private func peek(_ card: VesperCard) -> some View {
        let line = card.needs.count == 1 ? card.needs[0].ask : card.needs.map(\.project).joined(separator: " · ")
        return HStack(alignment: .top, spacing: 11) {
            if let image = PearlOrb.image {
                Image(nsImage: image).resizable().interpolation(.high).frame(width: 34, height: 34)
                    .shadow(color: Theme.needsDot.opacity(0.25), radius: 6)
            }
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(card.title).font(.system(size: 14.5, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                    Spacer(minLength: 0)
                    Text("now").font(.system(size: 11)).foregroundStyle(Ink.muted)
                }
                Text(line)
                    .font(.system(size: 12.5)).foregroundStyle(Ink.body)
                    .lineSpacing(1.5).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { if let first = card.needs.first { relay.handle(.focus(first)) } }
    }

    private func avatar(_ need: NeedCard, size: CGFloat = 24) -> some View {
        Text(need.initials)
            .font(.system(size: size * 0.42, weight: .bold)).foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Theme.avatar(need.project), in: RoundedRectangle(cornerRadius: size / 3, style: .continuous))
    }

    /// "kya pending hai": one line per agent, what it is waiting for.
    private func queueRow(_ index: Int, _ need: NeedCard) -> some View {
        HStack(alignment: .top, spacing: 10) {
            avatar(need, size: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text([need.project, need.age].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.system(size: 11.5, weight: .medium)).foregroundStyle(Ink.muted).lineLimit(1)
                Text(need.ask)
                    .font(.system(size: 12.5)).foregroundStyle(Ink.body)
                    .lineSpacing(1.5).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Text("\(index + 1)")
                .font(.system(size: 11, weight: .bold)).foregroundStyle(Ink.amber)
                .frame(width: 20, height: 20)
                .background(Ink.amberFill, in: Circle())
        }
        .padding(10)
        .background(Ink.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Ink.stroke, lineWidth: 0.5))
        .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .onTapGesture { relay.handle(.focus(need)) }
    }

    private func tag(_ signal: Signal) -> some View {
        let needs = signal == .needsYou
        return HStack(spacing: 5) {
            Circle().fill(needs ? Theme.needsDot : Ink.muted).frame(width: 6, height: 6)
            Text(signal.rawValue).font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(needs ? Ink.amber : Ink.muted)
        .padding(.horizontal, 9).padding(.vertical, 4)
        .background(needs ? Ink.amberFill : Ink.fill, in: Capsule())
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.system(size: 11, weight: .medium)).foregroundStyle(Ink.muted)
    }

    private func line(_ text: String, limit: Int = 1) -> some View {
        Text(text.split(whereSeparator: \.isWhitespace).joined(separator: " "))
            .font(.system(size: 12.5)).foregroundStyle(Ink.body)
            .lineSpacing(2).lineLimit(limit).fixedSize(horizontal: false, vertical: true)
            .help(text)
    }

    private func sentLines(_ messages: [SentMessage]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(messages.enumerated()), id: \.offset) { _, message in
                HStack {
                    line(message.text)
                    Spacer(minLength: 0)
                    caption(message.age).fixedSize()
                }
            }
        }
    }

    @ViewBuilder
    private func overview(_ need: NeedCard, expanded: Bool) -> some View {
        let task = need.content
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 7) {
                Button { relay.handle(.open(need.id)) } label: {
                    HStack(spacing: 6) {
                        avatar(need, size: 23)
                        Text(need.project).font(.system(size: 16, weight: .semibold))
                            .tracking(-0.2).foregroundStyle(Ink.primary).lineLimit(1)
                        Image(systemName: "arrow.up.right").font(.system(size: 10)).foregroundStyle(Ink.muted)
                    }
                }.buttonStyle(.plain).help("Open task on dashboard")
                Spacer(minLength: 0)
                tag(need.signal).fixedSize()
                if !need.age.isEmpty { caption(need.age).fixedSize() }
                closeButton
            }
            if let title = task.task {
                Text(title).font(.system(size: 14, weight: .medium)).foregroundStyle(Ink.primary)
                    .lineLimit(1).help(title)
            }
        }
        if let now = task.now, now != task.task {
            VStack(alignment: .leading, spacing: 3) {
                caption("Now")
                line(now, limit: 2)
            }
        }
        if !task.sent.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                caption("You sent")
                if task.sent.count <= 3 {
                    sentLines(task.sent)
                } else {
                    ScrollView { sentLines(task.sent) }.frame(height: 60)
                }
            }
        }
        if task.ask != nil || !need.options.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                Text("Needs you").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(Ink.amber)
                if let ask = task.ask {
                    Text(ask).font(.system(size: 13, weight: .medium)).foregroundStyle(Ink.amber)
                        .lineSpacing(2).lineLimit(3).fixedSize(horizontal: false, vertical: true).help(ask)
                }
                if !need.options.isEmpty {
                    ForEach(Array(stride(from: 0, to: need.options.count, by: 2)), id: \.self) { start in
                        HStack(spacing: 6) {
                            ForEach(Array(need.options.dropFirst(start).prefix(2).enumerated()), id: \.offset) { _, option in
                                Button { relay.handle(.choose(need, option)) } label: {
                                    Text(Self.chip(option)).font(.system(size: 12, weight: .medium))
                                        .foregroundStyle(Ink.primary).lineLimit(1)
                                        .padding(.horizontal, 11).padding(.vertical, 5)
                                        .background(Ink.fill, in: Capsule())
                                        .overlay(Capsule().stroke(Ink.stroke, lineWidth: 1))
                                }.buttonStyle(.plain).help(option)
                            }
                        }
                    }
                }
            }
            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
            .background(Ink.amberFill.opacity(0.52), in: RoundedRectangle(cornerRadius: 15))
        }
        if !task.dependencies.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                Button { relay.handle(.dependencies) } label: {
                    HStack(spacing: 6) {
                        caption("Waiting on · \(task.dependencies.count)")
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 10, weight: .semibold)).foregroundStyle(Ink.muted)
                    }
                }.buttonStyle(.plain)
                if expanded {
                    ForEach(Array(task.dependencies.enumerated()), id: \.offset) { _, dependency in line(dependency) }
                }
            }
        }
        if let url = task.review {
            HStack {
                caption("Review")
                line((url.host ?? "") + (url.path == "/" ? "" : url.path))
                Spacer(minLength: 0)
                Button("Open") { relay.handle(.review(need, url)) }
                    .buttonStyle(.plain).font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.ink)
                    .padding(.horizontal, 12).padding(.vertical, 5).background(Ink.primary, in: Capsule())
                    .help(url.absoluteString)
            }
        }
        if let next = task.next {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                caption("Next")
                line(next)
            }
        }
    }

    @ViewBuilder
    private func footer(_ card: VesperCard) -> some View {
        if let sending = card.sending {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Sending to \(sending.need.project) in 4s")
                        .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                    Spacer(minLength: 0)
                    Button("Cancel") { relay.handle(.cancel) }
                        .buttonStyle(.plain)
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(Ink.amber)
                }
                line(sending.text, limit: 3)
                Countdown(sending: sending)
                Text("Say “ruko” to stop it.").font(.system(size: 11)).foregroundStyle(Ink.muted)
            }
        } else if let sent = card.sent {
            Label(sent, systemImage: "checkmark.circle.fill")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(Ink.mint)
        } else if let hint = card.hint {
            Text(hint).font(.system(size: 12, weight: .medium)).foregroundStyle(Ink.amber)
        }
    }

    /// The short label for an option: "go: start them, after …" shows as "go".
    nonisolated static func chip(_ option: String) -> String {
        let lead = option.split(separator: ":", maxSplits: 1).first.map(String.init) ?? option
        let text = lead.trimmingCharacters(in: .whitespaces)
        return text.count > 34 ? String(text.prefix(33)) + "…" : text
    }

}

/// The few seconds before an answer goes to an agent, drawn as a draining bar.
private struct Countdown: View {
    let sending: VesperCard.Sending

    var body: some View {
        TimelineView(.animation) { context in
            let remaining = max(0, min(1, 1 - context.date.timeIntervalSince(sending.began) / sending.seconds))
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(Ink.fill)
                    Capsule().fill(Theme.needsDot).frame(width: proxy.size.width * remaining)
                }
            }
        }
        .frame(height: 4)
    }
}

/// `Vesper --snapshot-card out.png`: the card in each mode, from live sessions.
enum CardSnapshot {
    /// An offline fixture for comparing the overview, list and countdown at actual card width.
    private static func fixture() throws -> [NeedCard] {
        let now = Date().timeIntervalSince1970 * 1000
        let json = #"""
        [{"id":"demo","projectName":"doubt-platform","status":"needs_you","updatedAt":\#(now - 180000),
          "brief":{"task":"Tutor review flow","headline":"Built the review screen and published a preview.",
          "needs_you":{"ask":"Ship the new review flow to all tutors?","options":["Approve: ship the flow","Hold: wait for QA"]},
          "dependencies":[{"what":"Sign-off","state":"waiting","on":"you"},{"what":"QA pass","state":"met","on":"agent"}],
          "next":"Roll out to the first cohort."}},
         {"id":"other","projectName":"video-studio","status":"needs_you","updatedAt":\#(now - 660000),
          "brief":{"needs_you":{"ask":"Which cut should we send to the editor?"}}}]
        """#
        let sessions = try JSONDecoder().decode([Session].self, from: Data(json.utf8))
        let detail = SessionDetails(last_request: "Show the tutor a preview before publishing", last_request_at: now - 720000,
                                    links: ["https://example.org/tutor/preview"])
        return sessions.map { NeedCard(session: $0, details: detail, sent: []) }
    }

    @MainActor
    static func write(to path: String) async -> Bool {
        let needs: [NeedCard]
        if CommandLine.arguments.contains("--fixture") {
            needs = (try? fixture()) ?? []
        } else {
            guard let sessions = try? await API.sessions() else { return false }
            needs = sessions.filter { $0.signal == .needsYou }
                .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }.map(NeedCard.init)
        }
        guard let first = needs.first(where: { !$0.options.isEmpty }) ?? needs.first else { return false }
        var sending = VesperCard(mode: .overview, needs: [first])
        sending.sending = .init(need: first, text: first.options.first ?? "go", seconds: 4)
        let cards: [VesperCard] = [
            VesperCard(mode: .peek, needs: [first]),
            VesperCard(mode: .overview, needs: [first], expanded: true),
            VesperCard(mode: .queue, needs: Array(needs.prefix(4))),
            sending
        ]
        CardView.snapshotting = true
        let relay = CardRelay()
        let row = HStack(alignment: .top, spacing: 0) {
            ForEach(Array(cards.enumerated()), id: \.offset) { _, card in
                let state = OrbState()
                let _ = { state.card = card }()
                CardView(state: state, relay: relay)
            }
        }
        .padding(20)
        .background(LinearGradient(colors: [Color(red: 0.36, green: 0.42, blue: 0.55), Color(red: 0.62, green: 0.52, blue: 0.6)],
                                    startPoint: .topLeading, endPoint: .bottomTrailing))
        let renderer = ImageRenderer(content: row)
        renderer.scale = 2
        guard let cg = renderer.cgImage,
              let data = NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:]) else { return false }
        return (try? data.write(to: URL(fileURLWithPath: path))) != nil
    }
}
