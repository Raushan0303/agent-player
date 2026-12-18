import SwiftUI

extension WorkItem {
    var icon: String {
        switch kind {
        case .ask: "bubble.left.and.text.bubble.right"
        case .review: "checkmark.seal"
        case .computer: "cursorarrow.rays"
        case .need: "hand.raised"
        case .answer: answer?.symbol ?? "sparkles"
        }
    }

    /// The Core's signals: amber when it waits on the user, rose when it failed, teal for work.
    var tint: Color {
        if phase == .needsYou { return Theme.amber }
        if phase == .failed { return Theme.rose }
        if phase == .done { return Theme.tealSoft }
        switch kind {
        case .ask, .computer, .answer: return Theme.teal
        case .review: return Theme.text
        case .need: return Theme.amber
        }
    }

    var role: String {
        switch kind {
        case .ask: "Question"
        case .review: "Review"
        case .computer: "Activity"
        case .need: "Needs you"
        case .answer: "Answer"
        }
    }
}

/// A hairline rule, the Core's divider.
struct Hairline: View {
    var body: some View { Rectangle().fill(Theme.line).frame(height: 0.8).accessibilityHidden(true) }
}

struct WorkMark: View {
    let item: WorkItem
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 7, style: .continuous)
        Image(systemName: item.icon)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(item.tint)
            .frame(width: 26, height: 26)
            .background(item.tint.opacity(0.09), in: shape)
            .overlay(shape.strokeBorder(item.tint.opacity(0.32), lineWidth: 0.8))
            .accessibilityHidden(true)
    }
}

struct WorkLabel: View {
    let item: WorkItem
    let relay: CardRelay
    @State private var hovering = false
    private var hideable: Bool { item.kind == .need || item.terminal }
    private var showsHide: Bool { hovering && hideable }

    var body: some View {
        Button { relay.open(item.id) } label: {
            HStack(spacing: 9) {
                WorkMark(item: item)
                Text(item.project).font(.jost(14, .regular)).foregroundStyle(Theme.text).truncationMode(.middle)
                Spacer(minLength: 0)
                if item.terminal {
                    Image(systemName: item.phase == .done ? "checkmark" : "exclamationmark.circle")
                        .font(.system(size: 10.5, weight: .semibold)).foregroundStyle(item.tint)
                }
                Text(item.status)
                    .font(.mono(10.5)).kerning(0.5).textCase(.uppercase).monospacedDigit()
                    .foregroundStyle(item.phase == .needsYou ? Theme.amber : Theme.muted)
                    .layoutPriority(1)
                    .opacity(showsHide ? 0 : 1)
            }
            .lineLimit(1)
            .padding(.leading, 7).padding(.trailing, 14)
            .frame(width: WorkPose.chipSize.width, height: WorkPose.chipSize.height)
            .background(item.phase == .needsYou ? Theme.amber.opacity(0.06) : Color.clear,
                        in: RoundedRectangle(cornerRadius: WorkPose.cornerRadius, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: WorkPose.cornerRadius, style: .continuous))
        }
        .buttonStyle(.plain)
        .overlay(alignment: .trailing) {
            if showsHide {
                Button { relay.dismiss(item.id) } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .bold)).foregroundStyle(Theme.muted)
                        .frame(width: 22, height: 22)
                        .overlay(Circle().strokeBorder(Theme.lineStrong, lineWidth: 0.8))
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 9)
                .help("Hide until it needs you again")
                .transition(.opacity)
            }
        }
        .onHover { inside in withAnimation(.easeOut(duration: 0.14)) { hovering = inside } }
        .contextMenu {
            if hideable { Button("Hide") { relay.dismiss(item.id) } }
        }
        .accessibilityLabel("\(item.role), \(item.project), \(item.status)")
        .accessibilityAction(named: "Hide") { if hideable { relay.dismiss(item.id) } }
        .help("Look inside " + item.project)
    }
}

/// Content is measured once at the final width, outside the moving clip.
/// No question, verdict or step needs to rewrap on each frame of a morph.
struct WorkDetail: View {
    let item: WorkItem
    let panel: Bool
    let card: VesperCard?
    let relay: CardRelay
    var slot = 0
    var arrival = 0.0
    var preview = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    var body: some View {
        VStack(alignment: .leading, spacing: panel ? 17 : 14) {
            if item.kind == .need, let card, let need = card.needs.first(where: { $0.id == item.source }) {
                NeedNotification(need: need, card: card, relay: relay,
                                 overflow: slot == 1 ? max(0, card.needs.count - 2) : 0,
                                 landing: panel ? 0 : arrival + CardMotion(slot: slot).landing,
                                 previewTime: preview ? 2 : nil, panel: panel)
                if card.focused?.id == need.id { CardFooter(card: card, relay: relay) }
            } else if item.kind == .answer, let visual = item.answer {
                AnswerView(item: item, visual: visual, panel: panel, relay: relay)
            } else {
                header
                switch item.kind {
                case .ask: question
                case .review: review
                case .computer: computer
                case .need, .answer: Text(item.title).font(.jost(15)).foregroundStyle(Theme.text)
                }
            }
        }
        .padding(.horizontal, panel ? 22 : 19).padding(.vertical, panel ? 20 : 17)
        .frame(width: panel ? WorkPose.panelWidth : CardView.width, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var header: some View {
        HStack(spacing: 10) {
            HStack(spacing: 10) {
                WorkMark(item: item)
                Text(item.project).font(.jost(14.5, .medium)).foregroundStyle(Theme.text)
                    .lineLimit(1).truncationMode(.middle)
                Text(item.role).coreLabel(10)
                Spacer(minLength: 0)
                Group {
                    if item.phase == .cooking && !relay.paused && !preview {
                        Text(item.startedAt, style: .timer)
                    } else {
                        let elapsed = max(0, Int((item.finishedAt ?? .now).timeIntervalSince(item.startedAt)))
                        Text(String(format: "%d:%02d", elapsed / 60, elapsed % 60))
                    }
                }
                .font(.mono(11)).monospacedDigit().foregroundStyle(Theme.muted).fixedSize()
            }
            .contentShape(Rectangle())
            .onTapGesture { if !panel { relay.open(item.id) } }
            CardClose { if panel { relay.close() } else { relay.fold(item.id) } }
        }
    }

    private func headline(_ text: String) -> some View {
        Text(text).font(.jost(panel ? 23 : 20, .light)).foregroundStyle(Theme.text)
            .lineSpacing(1.5).fixedSize(horizontal: false, vertical: true)
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.jost(13, .regular)).foregroundStyle(Theme.muted)
    }

    private var question: some View {
        Group {
            VStack(alignment: .leading, spacing: 9) {
                headline(item.title)
                Label(item.inPlace ? "Asked the session itself" : "Asked a read-only copy while the session was busy",
                      systemImage: item.inPlace ? "bubble.left" : "doc.on.doc")
                    .font(.jost(13, .regular)).foregroundStyle(Theme.muted)
            }
            Hairline()
            if let answer = item.result {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Answer").coreLabel(10, color: Theme.teal)
                    Text(answer).font(.jost(15.5, .light)).foregroundStyle(Theme.body)
                        .lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                }
            } else {
                caption(item.phase == .failed ? "The session didn’t return an answer." : "Waiting for an answer…")
            }
        }
    }

    @ViewBuilder
    private var review: some View {
        if let verdict = item.verdict, item.phase == .needsYou {
            VStack(alignment: .leading, spacing: 11) {
                HStack(spacing: 10) {
                    StageVerdictBadge(verdict: verdict, small: true)
                    caption(item.title).lineLimit(2)
                }
                headline(item.result ?? item.title)
            }
            if panel && !item.issues.isEmpty {
                Hairline()
                VStack(alignment: .leading, spacing: 14) {
                    Text(item.issues.count == 1 ? "1 issue" : "\(item.issues.count) issues").coreLabel(10)
                    ForEach(Array(item.issues.enumerated()), id: \.offset) { _, issue in
                        HStack(alignment: .top, spacing: 11) {
                            Rectangle().strokeBorder(issue.severity == "high" ? Theme.rose : Theme.amber, lineWidth: 1.2)
                                .frame(width: 7, height: 7).rotationEffect(.degrees(45)).padding(.top, 6)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(issue.what).font(.jost(14.5, .regular)).foregroundStyle(Theme.text)
                                if !issue.fix.isEmpty {
                                    Text(issue.fix).font(.jost(13.5, .light)).foregroundStyle(Theme.muted)
                                }
                                if !issue.where.isEmpty {
                                    Text(issue.where).font(.mono(10.5)).foregroundStyle(Theme.dim)
                                }
                            }
                            .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            HStack(spacing: 10) {
                action("Approve", icon: "checkmark", primary: verdict == "good") { relay.decide(.approve(item.source)) }
                action("Redo", icon: "arrow.uturn.backward", primary: verdict != "good") { relay.decide(.redo(item.source)) }
            }
        } else {
            headline(item.title)
            caption(item.result ?? (item.phase == .failed ? "The review couldn’t finish." : "Reviewing the changes…"))
        }
    }

    private var computer: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                headline(item.app ?? item.title)
                Spacer()
                if !item.steps.isEmpty {
                    Text("Step \(item.steps.count)" + (item.totalSteps.map { " of \($0)" } ?? "")).coreLabel(10)
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(item.steps.indices, id: \.self) { i in
                    let last = i == item.steps.count - 1
                    let active = last && item.phase == .cooking
                    HStack(spacing: 13) {
                        ZStack {
                            if !last {
                                Rectangle().fill(Theme.line).frame(width: 1, height: 22).offset(y: 20)
                            }
                            if active {
                                StateGlyph(kind: .working, size: 7)
                            } else {
                                Image(systemName: last && item.phase == .failed ? "xmark" : "checkmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(last && item.phase == .failed ? Theme.rose : Theme.muted)
                            }
                        }
                        .frame(width: 22, height: 22)
                        Text(item.steps[i]).font(.jost(14.5, active ? .regular : .light))
                            .foregroundStyle(active ? Theme.text : Theme.muted).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10).frame(height: 42)
                    .background {
                        if active {
                            RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Theme.teal.opacity(0.06))
                            if !reduced && !relay.paused {
                                WorkLight(phase: preview ? 0.40 : nil, tint: Theme.teal)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                        }
                    }
                }
            }
            if item.phase == .cooking {
                action("Stop", icon: "stop.fill", primary: false) { relay.stop() }
            } else {
                caption(item.result ?? (item.phase == .done ? "Done" : "Couldn’t finish"))
            }
        }
    }
}
