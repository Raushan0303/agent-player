import SwiftUI

enum CardAction {
    case review(NeedCard, URL), dependencies, open(String), focus(NeedCard), choose(NeedCard, String), cancel, close
    /// The key typed in the field, or nil to take it from the clipboard.
    case saveKey(NeedCard, String?)
    case guide(NeedCard), link(URL)
    case more, dismiss(String)
}

@MainActor
final class CardRelay {
    var handle: (CardAction) -> Void = { _ in }
}

/// Ink on dark Liquid Glass, as on an iPhone notification: white, two greys, amber for "needs you".
private enum Ink {
    static let primary = Color.white
    static let body = Color.white.opacity(0.86)
    static let muted = Color.white.opacity(0.55)
    static let amber = Color(red: 1.0, green: 0.73, blue: 0.36)
    static let fill = Color.white.opacity(0.12)
    static let mint = Color(red: 0.45, green: 0.88, blue: 0.62)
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

/// The top-right card, where macOS shows notifications: Liquid Glass and SF Pro,
/// one sentence and at most two buttons. Everything else is on the dashboard.
struct CardView: View {
    /// ImageRenderer can't draw Liquid Glass, so snapshots fall back to a dark fill.
    nonisolated(unsafe) static var snapshotting = false

    static let width: CGFloat = 356
    /// An agent waiting on the user gets a little more room: the steps and the key field.
    static let wide: CGFloat = 404
    static let margin: CGFloat = 14 // room for the shadow inside the panel

    let state: OrbState
    let relay: CardRelay
    @State private var key = ""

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
            case .peek: peek(card)
            case .queue: queue(card)
            case .overview:
                if let need = card.needs.first {
                    if let reading = card.asking { asking(need, reading, stored: card.stored) } else { overview(need) }
                }
            }
            footer(card)
        }
        .padding(16)
        .frame(width: card.mode == .peek ? Self.width - 24 : card.asking != nil ? Self.wide : Self.width, alignment: .leading)
        .background { glass }
        .shadow(color: .black.opacity(0.22), radius: 18, y: 8)
        .animation(.smooth(duration: 0.3), value: card)
    }

    @ViewBuilder
    private var glass: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        if Self.snapshotting {
            shape.fill(Color(white: 0.13).opacity(0.94))
        } else {
            Color.clear.glassEffect(.regular, in: shape)
        }
    }

    private var closeButton: some View {
        Button { relay.handle(.close) } label: {
            Image(systemName: "xmark").font(.system(size: 9.5, weight: .bold))
                .foregroundStyle(Ink.muted).frame(width: 22, height: 22)
                .background(Ink.fill, in: Circle())
        }
        .buttonStyle(.plain)
        .help("Close")
    }

    private func avatar(_ need: NeedCard, size: CGFloat) -> some View {
        Text(need.initials)
            .font(.system(size: size * 0.38, weight: .semibold)).foregroundStyle(.white)
            .frame(width: size, height: size)
            .background(Theme.avatar(need.project).gradient, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
    }

    private func status(_ need: NeedCard) -> some View {
        let waiting = need.signal == .needsYou
        return HStack(spacing: 5) {
            Circle().fill(waiting ? Ink.amber : Ink.muted).frame(width: 6, height: 6)
            Text([need.signal.rawValue, need.age].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.system(size: 12.5)).foregroundStyle(waiting ? Ink.amber : Ink.muted).lineLimit(1)
        }
    }

    /// The slide-in: who, and the one line that matters.
    private func peek(_ card: VesperCard) -> some View {
        let first = card.needs.first
        let line = card.needs.count == 1 ? Glance.clause(first?.ask ?? "", words: 10)
            : card.needs.map(\.project).joined(separator: " · ")
        return HStack(spacing: 11) {
            if let first, card.needs.count == 1 { avatar(first, size: 34) }
            else if let image = PearlOrb.image { Image(nsImage: image).resizable().interpolation(.high).frame(width: 34, height: 34) }
            VStack(alignment: .leading, spacing: 2) {
                Text(card.title).font(.system(size: 14, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                Text(line).font(.system(size: 13)).foregroundStyle(Ink.body).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
        .onTapGesture { if let first { relay.handle(.focus(first)) } }
    }

    /// "kya pending hai": one row per agent.
    private func queue(_ card: VesperCard) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(card.title).font(.system(size: 15, weight: .semibold)).foregroundStyle(Ink.primary)
                Spacer()
                closeButton
            }
            ForEach(Array(card.needs.enumerated()), id: \.element.id) { index, need in
                if index > 0 { Divider().overlay(Ink.fill) }
                HStack(spacing: 10) {
                    avatar(need, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(need.project).font(.system(size: 14, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                        Text(Glance.clause(need.ask, words: 8)).font(.system(size: 12.5)).foregroundStyle(Ink.muted).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    Text(need.age).font(.system(size: 12)).foregroundStyle(Ink.muted)
                }
                .contentShape(Rectangle())
                .onTapGesture { relay.handle(.focus(need)) }
            }
        }
    }

    /// One task: who, its state, one sentence, and the decision as buttons.
    private func overview(_ need: NeedCard) -> some View {
        let task = need.content
        let waiting = need.signal == .needsYou
        let line = waiting ? firstText(task.ask, need.ask) : firstText(task.now, task.task, need.ask)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                avatar(need, size: 36)
                VStack(alignment: .leading, spacing: 1) {
                    Text(need.project).font(.system(size: 15, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                    status(need)
                }
                Spacer(minLength: 0)
                closeButton
            }
            .contentShape(Rectangle())
            .onTapGesture { relay.handle(.open(need.id)) }
            .help("Open on the dashboard")
            if let line {
                Text(Glance.clause(line))
                    .font(.system(size: 15)).foregroundStyle(Ink.body)
                    .lineSpacing(1.5).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    .help(line)
            }
            actions(need, review: task.review)
        }
    }

    /// An agent is waiting on the user: what it needs in full, how to get it, and where to put it.
    private func asking(_ need: NeedCard, _ reading: NeedReading, stored: String?) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(spacing: 10) {
                avatar(need, size: 36)
                VStack(alignment: .leading, spacing: 1) {
                    Text(need.project).font(.system(size: 15, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                    status(need)
                }
                Spacer(minLength: 0)
                closeButton
            }
            .contentShape(Rectangle())
            .onTapGesture { relay.handle(.open(need.id)) }
            .help("Open on the dashboard")
            Text(reading.ask)
                .font(.system(size: 15)).foregroundStyle(Ink.body)
                .lineSpacing(1.5).lineLimit(4).fixedSize(horizontal: false, vertical: true)
            if !reading.steps.isEmpty {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(Array(reading.steps.enumerated()), id: \.offset) { index, step in
                        HStack(alignment: .firstTextBaseline, spacing: 9) {
                            Text("\(index + 1)")
                                .font(.system(size: 11, weight: .bold)).foregroundStyle(.black)
                                .frame(width: 18, height: 18)
                                .background(Color.white.opacity(0.85), in: Circle())
                            Text(step)
                                .font(.system(size: 13.5)).foregroundStyle(Ink.body)
                                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            if let secret = reading.secret { keyField(need, secret, stored: stored == secret.name) }
            // Once the key is in, the only thing left is the message to the agent.
            if reading.secret == nil || stored != reading.secret?.name { askingButtons(need, reading) }
        }
    }

    /// Where the key goes. Paste & save reads the clipboard, so nothing has to be typed.
    @ViewBuilder
    private func keyField(_ need: NeedCard, _ secret: NeedReading.Secret, stored: Bool) -> some View {
        if stored {
            Label("Saved \(secret.name) in \(secret.file)", systemImage: "checkmark.circle.fill")
                .font(.system(size: 13, weight: .medium)).foregroundStyle(Ink.mint).lineLimit(1)
        } else {
            VStack(alignment: .leading, spacing: 7) {
                Text("\(secret.name) → \(secret.file)")
                    .font(.system(size: 11.5, weight: .medium, design: .monospaced)).foregroundStyle(Ink.muted)
                    .lineLimit(1).truncationMode(.middle)
                HStack(spacing: 8) {
                    SecureField("Paste the key", text: $key)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13))
                        .padding(.horizontal, 12)
                        .frame(height: 32)
                        .background(Ink.fill, in: Capsule())
                        .onSubmit { saveKey(need) }
                    button(key.isEmpty ? "Paste & save" : "Save", primary: true) { saveKey(need) }
                        .frame(width: 118)
                        .help("Saves it in the project's \(secret.file). Only the name goes to the agent.")
                }
            }
        }
    }

    private func saveKey(_ need: NeedCard) {
        let typed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        key = ""
        relay.handle(.saveKey(need, typed.isEmpty ? nil : typed))
    }

    @ViewBuilder
    private func askingButtons(_ need: NeedCard, _ reading: NeedReading) -> some View {
        // Something to do by hand comes first: the agent's options are for a decision.
        let options = reading.secret == nil && !reading.guide ? Array(need.options.prefix(2)) : []
        if !options.isEmpty {
            HStack(spacing: 8) {
                ForEach(Array(options.enumerated()), id: \.offset) { index, option in
                    button(Self.chip(option), primary: index == 0) { relay.handle(.choose(need, option)) }.help(option)
                }
            }
        } else if reading.guide || reading.link != nil {
            HStack(spacing: 8) {
                if reading.guide {
                    button("Guide me", primary: reading.secret == nil) { relay.handle(.guide(need)) }
                        .help("Vesper opens it and tells you each step")
                }
                if let link = reading.link {
                    button("Open page", primary: false) { relay.handle(.link(link)) }.help(link.absoluteString)
                }
            }
        }
    }

    @ViewBuilder
    private func actions(_ need: NeedCard, review: URL?) -> some View {
        let options = Array(need.options.prefix(2))
        if !options.isEmpty {
            HStack(spacing: 8) {
                ForEach(Array(options.enumerated()), id: \.offset) { index, option in
                    button(Self.chip(option), primary: index == 0) { relay.handle(.choose(need, option)) }.help(option)
                }
            }
        } else if let review {
            HStack(spacing: 8) {
                button("Review", primary: true) { relay.handle(.review(need, review)) }.help(review.absoluteString)
                button("Open task", primary: false) { relay.handle(.open(need.id)) }
            }
        }
    }

    private func button(_ title: String, primary: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(primary ? Color.black : Ink.primary)
                .lineLimit(1)
                .frame(maxWidth: .infinity, minHeight: 32)
                .background(primary ? AnyShapeStyle(Color.white.opacity(0.92)) : AnyShapeStyle(Ink.fill), in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func footer(_ card: VesperCard) -> some View {
        if let sending = card.sending {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Sending to \(sending.need.project)…")
                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(Ink.primary).lineLimit(1)
                    Spacer(minLength: 0)
                    Button("Cancel") { relay.handle(.cancel) }
                        .buttonStyle(.plain)
                        .font(.system(size: 13, weight: .semibold)).foregroundStyle(Ink.amber)
                }
                Countdown(sending: sending)
            }
        } else if let sent = card.sent {
            Label(sent, systemImage: "checkmark.circle.fill")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Ink.mint)
        } else if let hint = card.hint {
            Text(hint).font(.system(size: 13, weight: .medium)).foregroundStyle(Ink.amber)
                .lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The short label for an option: "go: start them, after …" shows as "go".
    nonisolated static func chip(_ option: String) -> String { Glance.button(option) }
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
        var keyed = first
        keyed.reading = NeedReading(
            say: "", ask: "It needs your ElevenLabs API key to turn the tutor's answers into voice.",
            steps: ["Open ElevenLabs and sign in", "Go to Settings → API Keys", "Create a key and copy it"],
            secret: .init(name: "ELEVENLABS_API_KEY", file: ".env"),
            link: URL(string: "https://elevenlabs.io/app/settings/api-keys"), guide: true)
        var guided = first
        guided.reading = NeedReading(
            say: "", ask: "Sign in to Instagram in Chrome so it can read your reel insights.",
            steps: ["Open instagram.com in Chrome", "Sign in with your account", "Say “ho gaya” when you see your feed"],
            secret: nil, link: URL(string: "https://www.instagram.com/"), guide: true)
        var saved = VesperCard(mode: .overview, needs: [keyed])
        saved.stored = "ELEVENLABS_API_KEY"
        saved.sending = .init(need: keyed, text: "saved", seconds: 4)
        let cards: [VesperCard] = [
            VesperCard(mode: .overview, needs: [keyed]),
            VesperCard(mode: .overview, needs: [guided]),
            saved,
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
