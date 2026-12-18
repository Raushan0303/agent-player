import SwiftUI

// MARK: - Status: the Core's status line, under the orb

/// One mono line says what Vesper is doing ("LISTENING", "TYPING INTO CODE"), on obsidian; a rare
/// message comes as a small notice. Under it, the user's own words as they speak.
struct BriefingView: View {
    let state: OrbState

    var body: some View {
        let notice = state.hint
        let word = state.status
        VStack(spacing: 10) {
            ZStack(alignment: .top) {
                if !notice.isEmpty {
                    NoticeCard(text: notice)
                        .transition(.asymmetric(insertion: .scale(scale: 0.94, anchor: .top).combined(with: .opacity),
                                                removal: .opacity))
                } else if let word {
                    StatusCapsule(word: word, state: state)
                        .transition(.scale(scale: 0.88, anchor: .top).combined(with: .opacity))
                }
            }
            if !state.heard.isEmpty || !state.did.isEmpty {
                HeardCaption(text: state.heard, done: state.heardDone, did: state.did, aside: state.aside)
                    .transition(.asymmetric(insertion: .scale(scale: 0.97, anchor: .top).combined(with: .opacity),
                                            removal: .opacity.animation(.easeOut(duration: 0.45))))
            }
        }
        .animation(.spring(response: 0.38, dampingFraction: 0.82), value: notice)
        .animation(.spring(response: 0.38, dampingFraction: 0.82), value: word)
        .animation(.spring(response: 0.34, dampingFraction: 0.86), value: state.heard.isEmpty && state.did.isEmpty)
        .animation(.spring(response: 0.34, dampingFraction: 0.86), value: state.did)
        .animation(.easeOut(duration: 0.3), value: state.aside)
        .animation(.easeOut(duration: 0.25), value: state.heardDone)
        .environment(\.colorScheme, .dark)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .padding(.top, 8)
        .accessibilityElement(children: .combine)
    }
}

/// What the user is saying: soft while the words are coming (the newest always in view, older
/// ones slipping off the left), bright once Vesper has taken the sentence.
private struct HeardCaption: View {
    let text: String
    let done: Bool
    /// What Vesper did, a quieter line under their words.
    let did: String
    /// Heard, but not taken as a request: their words dim and a quiet line says so.
    var aside = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !text.isEmpty {
                HStack(alignment: .center, spacing: 11) {
                    if !done {
                        Image(systemName: "waveform")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Theme.teal)
                            .symbolEffect(.variableColor.iterative, options: .repeating)
                            .transition(.scale.combined(with: .opacity))
                    }
                    Text(text)
                        .font(.jost(16, done ? .regular : .light))
                        .foregroundStyle(aside ? Theme.dim : done ? Theme.text : Theme.muted)
                        .lineLimit(2)
                        .truncationMode(.head)
                        .lineSpacing(2)
                        .contentTransition(.interpolate)
                        .animation(.easeOut(duration: 0.18), value: text)
                        .frame(maxWidth: 380, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if !did.isEmpty {
                HStack(spacing: 7) {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 9.5, weight: .bold))
                    Text(did)
                        .font(.jost(13, .regular))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: 380, alignment: .leading)
                }
                .foregroundStyle(Theme.teal)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
            if aside && did.isEmpty {
                HStack(spacing: 7) {
                    Image(systemName: "ear")
                        .font(.system(size: 10, weight: .semibold))
                    Text("सुना, पर मेरे लिए नहीं लगा")
                        .font(.jost(13, .light))
                        .lineLimit(1)
                }
                .foregroundStyle(Theme.dim)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .obsidian(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// The status line in a capsule: a live sign of what is happening, then the word in mono caps
/// with the Core's blinking caret.
private struct StatusCapsule: View {
    let word: String
    let state: OrbState

    var body: some View {
        HStack(spacing: 9) {
            sign.frame(width: 18, height: 14)
            Text(word)
                .coreLabel(11, color: Theme.text)
                .contentTransition(.opacity)
                .lineLimit(1)
            Caret()
        }
        .padding(.leading, 13).padding(.trailing, 14)
        .frame(height: 30)
        .obsidian(Capsule(), tint: state.typingInto != nil ? Theme.teal : nil)
        .fixedSize()
    }

    @ViewBuilder
    private var sign: some View {
        if state.typingInto != nil {
            Image(systemName: "character.cursor.ibeam")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Theme.teal)
                .symbolEffect(.pulse, options: .repeating)
        } else {
            switch state.phase {
            case .listening, .idle: LevelMeter(level: state.level)
            case .thinking: ThinkingDots()
            case .working:
                Image(systemName: "circle.dotted")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.teal)
                    .symbolEffect(.rotate, options: .repeating)
            case .speaking:
                Image(systemName: "waveform")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Theme.tealSoft)
                    .symbolEffect(.variableColor.iterative, options: .repeating)
            }
        }
    }
}

/// Five teal bars that rise with the microphone.
private struct LevelMeter: View {
    let level: Float

    var body: some View {
        let heard = CGFloat(min(max(level, 0), 1))
        HStack(alignment: .center, spacing: 2) {
            ForEach(0..<5, id: \.self) { i in
                let shape: [CGFloat] = [0.45, 0.75, 1, 0.7, 0.4]
                Capsule()
                    .fill(Theme.teal.opacity(0.55 + 0.45 * Double(heard)))
                    .frame(width: 2, height: 3 + 11 * shape[i] * max(0.12, heard))
            }
        }
        .animation(.easeOut(duration: 0.09), value: heard)
        .accessibilityHidden(true)
    }
}

/// Three cream dots, one lit at a time.
private struct ThinkingDots: View {
    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { i in
                    let phase = (t * 2.2 - Double(i) * 0.33).truncatingRemainder(dividingBy: 1)
                    Circle().fill(Theme.text)
                        .frame(width: 3.5, height: 3.5)
                        .opacity(0.3 + 0.7 * max(0, sin(.pi * phase)))
                }
            }
        }
        .accessibilityHidden(true)
    }
}

/// The dashboard's block caret, blinking once a second.
private struct Caret: View {
    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.5)) { context in
            let on = Int(context.date.timeIntervalSinceReferenceDate * 2) % 2 == 0
            Rectangle().fill(Theme.text).frame(width: 6, height: 11).opacity(on ? 0.9 : 0)
        }
        .accessibilityHidden(true)
    }
}

/// Like a notification banner: the dotted globe as the app's mark, "VESPER", one or two lines.
private struct NoticeCard: View {
    let text: String
    private static let mark = OrbGlyph.image(side: 30, color: NSColor(red: 0.18, green: 0.83, blue: 0.75, alpha: 1))

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(nsImage: Self.mark)
                .frame(width: 30, height: 30)
            VStack(alignment: .leading, spacing: 3) {
                Text("Vesper").coreLabel(10, color: Theme.teal)
                Text(text)
                    .font(.jost(14, .regular))
                    .foregroundStyle(Theme.body)
                    .lineLimit(2)
                    .lineSpacing(1.5)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 13)
        .frame(width: 340)
        .obsidian(RoundedRectangle(cornerRadius: 12, style: .continuous), ticks: true)
    }
}
