import SwiftUI

enum CardAction {
    case review(NeedCard, URL), dependencies, open(String), focus(NeedCard), choose(NeedCard, String), cancel, close
    /// The key typed in the field, or nil to take it from the clipboard.
    case saveKey(NeedCard, String?)
    case guide(NeedCard), link(URL)
    case more, dismiss(String)
}

@MainActor @Observable
final class CardRelay {
    var handle: (CardAction) -> Void = { _ in }
    var open: (String) -> Void = { _ in }
    var close: () -> Void = {}
    var fold: (String) -> Void = { _ in }
    var decide: (StageAction) -> Void = { _ in }
    var stop: () -> Void = {}
    var hitRegion: (String, CGRect?) -> Void = { _, _ in }
    var paused = false
    var resized: (CGSize) -> Void = { _ in }
    var lifting = false
    var leavingID: String?

    func dismiss(_ id: String, reduced: Bool) {
        guard leavingID == nil, !lifting else { return }
        withAnimation(CardLift.animation(reduced)) {
            leavingID = id
        } completion: { [weak self] in
            guard let self, leavingID == id else { return }
            leavingID = nil
            if !lifting { handle(.dismiss(id)) }
        }
    }
}

enum Ink {
    static let inverse = Color(nsColor: .textBackgroundColor)
    static let fill = Color.primary.opacity(0.055)
    static let border = Color.primary.opacity(0.10)
}

/// Words cut down for a glance: the first clause, never the explanation after it.
enum Glance {
    static func clause(_ text: String, words: Int = 14) -> String {
        var line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        for mark in [": ", " — ", " – ", "; ", ". ", " (", ", or ", ", and ", " because ", " until "] {
            if let range = line.range(of: mark), line.distance(from: line.startIndex, to: range.lowerBound) >= 14 {
                line = String(line[..<range.lowerBound])
            }
        }
        let parts = line.split(separator: " ")
        if parts.count > words { line = parts.prefix(words).joined(separator: " ") + "…" }
        return line.trimmingCharacters(in: CharacterSet(charactersIn: " .,;:"))
    }

    private static let filler: Set<String> = ["the", "a", "an", "them", "it", "your", "this", "that", "my"]

    /// A button label of one to three words: "Approve: ship it" → "Approve",
    /// "Paste the drafted message to them yourself" → "Paste drafted message".
    static func button(_ option: String) -> String {
        // "Reply 'send it' and I file it…", "Say 'go' to start…": the words to say are the button.
        let lower = option.lowercased()
        if lower.hasPrefix("reply") || lower.hasPrefix("say"),
           let quoted = option.range(of: #"['‘"“][^'’"”]{1,20}['’"”]"#, options: .regularExpression) {
            let inner = option[quoted].dropFirst().dropLast()
            return inner.prefix(1).uppercased() + inner.dropFirst()
        }
        var lead = option.split(separator: ":", maxSplits: 1).first.map(String.init) ?? option
        lead = lead.filter { !"'\"‘’“”".contains($0) }
        for mark in [" and ", " or ", " to ", ", ", " — ", " ("] {
            if let range = lead.range(of: mark), lead.distance(from: lead.startIndex, to: range.lowerBound) >= 4 {
                lead = String(lead[..<range.lowerBound])
            }
        }
        var words = lead.split(whereSeparator: \.isWhitespace).map(String.init)
        if words.count > 3 { words = [words[0]] + words.dropFirst().filter { !filler.contains($0.lowercased()) } }
        let label = words.prefix(3).joined(separator: " ")
        return label.count > 24 ? String(label.prefix(23)) + "…" : label
    }
}

struct CardView: View {
    nonisolated static let width: CGFloat = 392
    static let margin: CGFloat = 16
    let state: OrbState
    let relay: CardRelay
    // ImageRenderer has no WindowServer backdrop. A time selects the offline
    // material and deterministic motion, including the connector reveal.
    var previewTime: Double?

    var body: some View {
        if let card = state.card {
            VStack(spacing: 12) {
                if card.mode == .queue {
                    surface {
                        queue(card)
                        CardFooter(card: card, relay: relay)
                    }
                    .modifier(CardDrop(motion: .init(slot: 0), previewTime: previewTime))
                } else {
                    ForEach(Array(card.visibleNeeds.enumerated()), id: \.element.id) { slot, need in
                        let motion = CardMotion(slot: slot)
                        surface {
                            NeedNotification(need: need, card: card, relay: relay,
                                             overflow: slot == 1 ? card.needs.count - 2 : 0,
                                             landing: motion.landing, previewTime: previewTime)
                            if card.focused?.id == need.id { CardFooter(card: card, relay: relay) }
                        }
                        .modifier(CardLift(leaving: relay.leavingID == need.id))
                        .modifier(CardDrop(motion: motion, previewTime: previewTime))
                        .zIndex(-Double(slot))
                    }
                }
            }
            .coordinateSpace(name: "notifications")
            .padding(Self.margin)
            .fixedSize()
            .modifier(CardViewport(preview: previewTime != nil, relay: relay))
            .modifier(CardLift(leaving: relay.lifting))
            .frame(maxHeight: .infinity, alignment: .top)
        } else {
            Color.clear.frame(width: Self.width + Self.margin * 2, height: 1)
        }
    }

    private func surface(@ViewBuilder _ content: () -> some View) -> some View {
        let shape = RoundedRectangle(cornerRadius: 27, style: .continuous)
        return VStack(alignment: .leading, spacing: 14, content: content)
            .padding(.horizontal, 19).padding(.vertical, 17)
            .frame(width: Self.width, alignment: .leading)
            .background {
                Group {
                    if previewTime != nil {
                        shape.fill(.linearGradient(colors: [.white.opacity(0.88), .white.opacity(0.68)],
                                                   startPoint: .topLeading, endPoint: .bottomTrailing))
                            .overlay(shape.strokeBorder(.white.opacity(0.85), lineWidth: 0.85))
                    } else {
                        GlassEffectContainer { Color.clear.glassEffect(.regular, in: shape) }
                    }
                }
                .shadow(color: .black.opacity(0.12), radius: 9, y: 5)
            }
    }

    /// The explicitly requested pending list remains a single window.
    func queue(_ card: VesperCard) -> some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack {
                Text(card.title).font(.system(size: 15, weight: .semibold))
                Spacer()
                CardClose { relay.handle(.close) }
            }
            ForEach(Array(card.needs.enumerated()), id: \.element.id) { index, need in
                if index > 0 { Divider() }
                HStack(spacing: 10) {
                    ProjectMark(need: need)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(need.project).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                        Text(Glance.clause(need.cardLine, words: 8))
                            .font(.system(size: 12.5)).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Text(need.age).font(.system(size: 12)).foregroundStyle(.secondary)
                }
                .contentShape(Rectangle())
                .onTapGesture { relay.handle(.focus(need)) }
            }
        }
    }

    nonisolated static func chip(_ option: String) -> String { Glance.button(option) }
}

struct CardFooter: View {
    let card: VesperCard
    let relay: CardRelay

    var body: some View {
        if let sending = card.sending {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Sending to \(sending.need.project)…")
                        .font(.system(size: 13, weight: .semibold)).lineLimit(1)
                    Spacer(minLength: 0)
                    Button("Cancel") { relay.handle(.cancel) }
                        .buttonStyle(.plain)
                        .font(.system(size: 13, weight: .semibold))
                }
                Countdown(sending: sending)
            }
        } else if let sent = card.sent {
            Label(sent, systemImage: "checkmark.circle.fill")
                .font(.system(size: 13, weight: .medium))
        } else if let hint = card.hint {
            Text(hint).font(.system(size: 13, weight: .medium))
                .lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// The host measures the whole stack, then constrains the panel to the usable
/// screen. A pair of tall key requests or a long queue can exceed that height.
private struct CardViewport: ViewModifier {
    let preview: Bool
    let relay: CardRelay
    @State private var idealHeight: CGFloat?

    func body(content: Content) -> some View {
        if preview {
            content
        } else {
            // Keep one view identity as the stack grows so the first card's
            // entrance and secure draft survive insertion of a second card.
            ScrollView {
                content.onGeometryChange(for: CGSize.self, of: { $0.size }) { size in
                    idealHeight = size.height
                    relay.resized(size)
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(width: CardView.width + 2 * CardView.margin)
            .frame(idealHeight: idealHeight)
        }
    }
}

private extension NeedCard {
    var cardLine: String {
        // A session title can be a copy of a user's prompt. Use only agent fields.
        let line = signal == .needsYou ? firstText(reading?.ask, content.ask, content.now) : firstText(content.now, content.ask)
        return line ?? (signal == .needsYou ? "Review the request" : headline)
    }
}

struct CardClose: View {
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark").font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(.secondary).frame(width: 22, height: 22)
                .background(Ink.fill, in: Circle())
        }
        .buttonStyle(.plain).help("Close").accessibilityLabel("Close")
    }
}

private struct ProjectMark: View {
    let need: NeedCard
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        Text(need.initials)
            .font(.system(size: 10.5, weight: .bold)).foregroundStyle(.white)
            .frame(width: 26, height: 26)
            .background(Theme.avatar(need.project).gradient, in: shape)
            .overlay(shape.strokeBorder(.white.opacity(0.22), lineWidth: 0.75))
            .accessibilityHidden(true)
    }
}

struct NeedNotification: View {
    let need: NeedCard
    let card: VesperCard
    let relay: CardRelay
    let overflow: Int
    let landing: Double
    let previewTime: Double?
    var panel = false
    @State private var inserted = Date()
    @Environment(\.accessibilityReduceMotion) private var reduced

    private var reading: NeedReading? { need.signal == .needsYou ? need.reading : nil }
    private var primary: Bool { card.focused?.id == need.id }

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            header
            Text(panel ? need.cardLine : Glance.clause(need.cardLine, words: 10))
                .font(.system(size: 20, weight: .semibold))
                .lineLimit(panel ? nil : 1).minimumScaleFactor(0.83)
                .help(need.cardLine).accessibilityLabel(need.cardLine)
                .contentShape(Rectangle())
                .onTapGesture { open() }
            if let visual = reading?.visual {
                CardVisual(visual: visual, landing: inserted.addingTimeInterval(landing),
                           previewSinceLanding: previewTime.map { $0 - landing })
            } else if let steps = reading?.steps, !steps.isEmpty {
                stepList(steps)
            }
            if let secret = reading?.secret, primary && card.stored == secret.name {
                Label("Saved \(secret.name) in \(secret.file)", systemImage: "checkmark.circle.fill")
                    .font(.system(size: 13, weight: .medium)).lineLimit(1)
            } else if card.sending == nil || !primary {
                actions.disabled(card.sending != nil)
            }
        }
    }

    private func open() {
        relay.handle(card.mode == .peek ? .focus(need) : .open(need.id))
    }

    private var header: some View {
        HStack(spacing: 9) {
            HStack(spacing: 9) {
                ProjectMark(need: need)
                Text(need.project)
                    .font(.system(size: 14, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                HStack(spacing: 5) {
                    Circle().fill(need.signal == .needsYou ? Theme.needsDot : .secondary)
                        .frame(width: 6, height: 6)
                    Text(need.signal.rawValue.lowercased()).foregroundStyle(.secondary)
                }
                .fixedSize()
                Spacer(minLength: 0)
                Text(need.age).monospacedDigit().foregroundStyle(.secondary).fixedSize()
            }
            .font(.system(size: 12, weight: .medium))
            .contentShape(Rectangle()).onTapGesture {
                if panel { open() } else { relay.open("need:" + need.id) }
            }
            .help(panel ? "Open task" : "Look inside")
            if overflow > 0 {
                Button("+\(overflow)") { relay.handle(.more) }
                    .font(.system(size: 12, weight: .semibold)).buttonStyle(.plain)
                    .padding(.horizontal, 7).frame(height: 22).background(Ink.fill, in: Capsule())
                    .help("Show all pending tasks")
            }
            CardClose {
                if panel {
                    relay.close()
                } else if card.needs.count > 1 {
                    relay.handle(.dismiss(need.id))
                } else {
                    relay.handle(.close)
                }
            }
            .disabled(card.sending != nil && card.needs.count > 1)
        }
    }

    private func stepList(_ steps: [String]) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(steps.indices, id: \.self) { index in
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    Text("\(index + 1)").font(.system(size: 11, weight: .semibold))
                        .monospacedDigit().frame(width: 19, height: 19)
                        .background(Ink.border, in: Circle())
                    Text(steps[index]).font(.system(size: 13))
                        .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                        .help(steps[index])
                }
            }
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(Ink.fill, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    @ViewBuilder
    private var actions: some View {
        if let reading, let secret = reading.secret {
            KeyEntry(need: need, secret: secret, relay: relay, preview: previewTime != nil) { secondaryAction(reading) }
                .id(secret.name + "|" + secret.file)
        } else if let reading, reading.guide {
            HStack(spacing: 9) {
                action("Guide me", icon: "sparkles") { relay.handle(.guide(need)) }
                if let link = reading.link { page(link) }
            }
        } else if !need.options.isEmpty {
            HStack(spacing: 9) {
                ForEach(Array(need.options.prefix(2).enumerated()), id: \.offset) { index, option in
                    action(CardView.chip(option), primary: index == 0) { relay.handle(.choose(need, option)) }
                        .help(option)
                }
            }
        } else if let link = reading?.link {
            page(link)
        } else if let url = need.content.review {
            HStack(spacing: 9) {
                action("Review", icon: "arrow.up.right") { relay.handle(.review(need, url)) }
                action("Open task", primary: false) { relay.handle(.open(need.id)) }
            }
        }
    }

    @ViewBuilder
    private func secondaryAction(_ reading: NeedReading) -> some View {
        if reading.guide {
            action("Guide me", icon: "sparkles", primary: false) { relay.handle(.guide(need)) }
                .contextMenu {
                    if let link = reading.link { Button("Open page") { relay.handle(.link(link)) } }
                }
        } else if let link = reading.link { page(link) }
    }

    private func page(_ link: URL) -> some View {
        action("Open page", icon: "arrow.up.right", primary: false) { relay.handle(.link(link)) }.help(link.absoluteString)
    }
}

/// Keep typed text local to this session and variable. A second notification
/// cannot see the first one's draft, even when the first card is dismissed.
private struct KeyEntry<Secondary: View>: View {
    let need: NeedCard
    let secret: NeedReading.Secret
    let relay: CardRelay
    let preview: Bool
    @ViewBuilder let secondary: () -> Secondary
    @State private var key = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text("\(secret.name) → \(secret.file)")
                .font(.system(size: 11.5, weight: .medium)).foregroundStyle(.secondary)
                .lineLimit(1).truncationMode(.middle)
            Group {
                if preview {
                    Text("Paste the key").foregroundStyle(.secondary)
                } else {
                    SecureField("Paste the key", text: $key)
                        .textFieldStyle(.plain).onSubmit(save)
                        .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .named("work")) }) {
                            relay.hitRegion("field:" + need.id, $0)
                        }
                        .onDisappear { relay.hitRegion("field:" + need.id, nil) }
                }
            }
            .font(.system(size: 13))
            .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 33, alignment: .leading)
            .background(Ink.fill, in: Capsule())
            HStack(spacing: 9) {
                action(key.isEmpty ? "Paste & save" : "Save", icon: "lock.fill", perform: save)
                    .help("Saves it in the project's \(secret.file). Only the name goes to the agent.")
                secondary()
            }
        }
    }

    private func save() {
        let typed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        key = ""
        relay.handle(.saveKey(need, typed.isEmpty ? nil : typed))
    }
}

@MainActor
func action(_ title: String, icon: String? = nil, primary: Bool = true,
                    perform: @escaping () -> Void) -> some View {
    Button(action: perform) {
        HStack(spacing: 6) {
            if let icon { Image(systemName: icon).font(.system(size: 11, weight: .semibold)) }
            Text(title).font(.system(size: 13, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.9)
        }
        .foregroundStyle(primary ? Ink.inverse : .primary)
        .frame(maxWidth: .infinity, minHeight: 35)
        .background(primary ? Color.primary : Ink.fill, in: Capsule())
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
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

