import SwiftUI

enum CardAction {
    case open(String), choose(NeedCard, String), cancel, close
}

@MainActor
final class CardRelay {
    var handle: (CardAction) -> Void = { _ in }
}

/// The top-right card, where macOS shows notifications. Same language as the
/// dashboard's "Needs you" cards: cream paper, plum ink, an amber tag, option chips.
struct CardView: View {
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
        .environment(\.colorScheme, .light)
    }

    private func content(_ card: VesperCard) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            header(card)
            if let answer = firstText(card.answer) {
                Text(answer)
                    .font(.system(size: 13.5))
                    .foregroundStyle(Theme.body)
                    .lineSpacing(2.5)
                    .lineLimit(6)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(card.needs) { need in
                row(need, single: card.needs.count == 1)
            }
            footer(card)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 16)
        .frame(width: Self.width, alignment: .leading)
        .background(Theme.cream, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(.white, lineWidth: 1))
        .shadow(color: Color(red: 0.114, green: 0.059, blue: 0.149).opacity(0.38), radius: 16, y: 9)
        .animation(.smooth(duration: 0.3), value: card)
    }

    private func header(_ card: VesperCard) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if let image = PearlOrb.image {
                    Image(nsImage: image).resizable().interpolation(.high).frame(width: 20, height: 20)
                }
                Text("Vesper").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.plumText)
                Text("·  Chief of Staff").font(.system(size: 12)).foregroundStyle(Theme.muted)
                Spacer(minLength: 0)
                Button { relay.handle(.close) } label: {
                    Image(systemName: "xmark").font(.system(size: 10.5, weight: .bold))
                        .foregroundStyle(Theme.muted).frame(width: 22, height: 22)
                        .background(Theme.plumText.opacity(0.06), in: Circle())
                }
                .buttonStyle(.plain)
                .help("Close")
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(card.title)
                    .font(.system(size: 16.5, weight: .semibold))
                    .tracking(-0.2)
                    .foregroundStyle(Theme.plumText)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if let first = card.needs.first { tag(first.signal) }
            }
        }
    }

    private func tag(_ signal: Signal) -> some View {
        let needs = signal == .needsYou
        return HStack(spacing: 5) {
            Circle().fill(needs ? Theme.needsDot : Theme.muted).frame(width: 6, height: 6)
            Text(signal.rawValue).font(.system(size: 11, weight: .semibold))
        }
        .foregroundStyle(needs ? Theme.needsText : Theme.muted)
        .padding(.horizontal, 9).padding(.vertical, 4)
        .background(needs ? Theme.needsTag : Theme.plumText.opacity(0.07), in: Capsule())
    }

    private func row(_ need: NeedCard, single: Bool) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Text(need.initials)
                    .font(.system(size: 10, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 24, height: 24)
                    .background(Theme.avatar(need.project), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                Text([need.project, need.age].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(.system(size: 11.5)).foregroundStyle(Theme.muted).lineLimit(1)
                Spacer(minLength: 0)
            }
            Text(need.task)
                .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Theme.plumText).lineLimit(1)
            Text(need.ask)
                .font(.system(size: 12.5)).foregroundStyle(Theme.body)
                .lineSpacing(2).lineLimit(single ? 4 : 2)
                .fixedSize(horizontal: false, vertical: true)
            if single, let why = need.why {
                Text(why)
                    .font(.system(size: 11.5)).foregroundStyle(Theme.muted)
                    .lineSpacing(1.5).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 6) {
                ForEach(Array(need.options.prefix(3).enumerated()), id: \.offset) { _, option in
                    Button { relay.handle(.choose(need, option)) } label: {
                        Text(Self.chip(option))
                            .font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.plumText)
                            .lineLimit(1)
                            .padding(.horizontal, 11).padding(.vertical, 5)
                            .background(Theme.plumText.opacity(0.05), in: Capsule())
                            .overlay(Capsule().stroke(Theme.plumText.opacity(0.16), lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .help(option)
                }
                Spacer(minLength: 0)
                Button { relay.handle(.open(need.id)) } label: {
                    Image(systemName: "arrow.up.right").font(.system(size: 11, weight: .bold))
                        .foregroundStyle(Theme.cream).frame(width: 28, height: 28)
                        .background(Theme.plumText, in: Circle())
                }
                .buttonStyle(.plain)
                .help("Open \(need.project)")
            }
        }
        .padding(12)
        .background(Theme.plumText.opacity(0.045), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .onTapGesture { relay.handle(.open(need.id)) }
    }

    @ViewBuilder
    private func footer(_ card: VesperCard) -> some View {
        if let sending = card.sending {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Sending “\(Self.chip(sending.text))” to \(sending.need.project)")
                        .font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.plumText).lineLimit(1)
                    Spacer(minLength: 0)
                    Button("Cancel") { relay.handle(.cancel) }
                        .buttonStyle(.plain)
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.needsText)
                }
                Countdown(seconds: sending.seconds)
                Text("Say “ruko” to stop it.").font(.system(size: 11)).foregroundStyle(Theme.muted)
            }
        } else if let sent = card.sent {
            Label(sent, systemImage: "checkmark.circle.fill")
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(Color(red: 0.133, green: 0.471, blue: 0.345))
        } else if let hint = card.hint {
            Text(hint).font(.system(size: 12, weight: .medium)).foregroundStyle(Theme.needsText)
        } else {
            Text(Self.hints(card))
                .font(.system(size: 11)).foregroundStyle(Theme.muted)
        }
    }

    /// The short label for an option: "go: start them, after …" shows as "go".
    static func chip(_ option: String) -> String {
        let lead = option.split(separator: ":", maxSplits: 1).first.map(String.init) ?? option
        let text = lead.trimmingCharacters(in: .whitespaces)
        return text.count > 34 ? String(text.prefix(33)) + "…" : text
    }

    private static func hints(_ card: VesperCard) -> String {
        guard let need = card.needs.first else { return "Say “bol ke batao” to hear it." }
        if let option = need.options.first {
            return "Say “\(chip(option))” to send it  ·  “dikhao” to open  ·  “bol ke batao” to hear"
        }
        return "Say “dikhao” to open it  ·  “bol ke batao” to hear"
    }
}

/// The few seconds before an answer goes to an agent, drawn as a draining bar.
private struct Countdown: View {
    let seconds: Double
    @State private var progress: CGFloat = 0

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.plumText.opacity(0.08))
                Capsule().fill(Theme.needsDot).frame(width: proxy.size.width * (1 - progress))
            }
        }
        .frame(height: 4)
        .onAppear { withAnimation(.linear(duration: seconds)) { progress = 1 } }
    }
}
