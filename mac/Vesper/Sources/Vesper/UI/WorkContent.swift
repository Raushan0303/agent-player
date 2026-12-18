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

    var tint: Color {
        if kind == .answer { return .indigo }
        if phase == .needsYou { return Theme.needsDot }
        if phase == .failed { return .red }
        if phase == .done { return .green }
        switch kind {
        case .ask: return .teal
        case .review: return .purple
        case .computer: return .blue
        case .need: return Theme.needsDot
        case .answer: return .indigo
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

struct WorkMark: View {
    let item: WorkItem
    var body: some View {
        Image(systemName: item.icon)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(item.tint)
            .frame(width: 26, height: 26)
            .background(item.tint.opacity(0.13), in: Circle())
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
            HStack(spacing: 8) {
                WorkMark(item: item)
                Text(item.project).font(.system(size: 13, weight: .semibold)).truncationMode(.middle)
                Spacer(minLength: 0)
                if item.terminal {
                    Image(systemName: item.phase == .done ? "checkmark" : "exclamationmark.circle")
                        .font(.system(size: 11, weight: .semibold)).foregroundStyle(item.tint)
                }
                Text(item.status)
                    .font(.system(size: 12, weight: .medium)).monospacedDigit()
                    .foregroundStyle(item.phase == .needsYou ? .primary : .secondary)
                    .layoutPriority(1)
                    .opacity(showsHide ? 0 : 1)
            }
            .lineLimit(1)
            .padding(.leading, 8).padding(.trailing, 16)
            .frame(width: WorkPose.chipSize.width, height: WorkPose.chipSize.height)
            .background(item.phase == .needsYou ? Theme.needsDot.opacity(0.14) : Color.clear, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .trailing) {
            if showsHide {
                Button { relay.dismiss(item.id) } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .bold)).foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(Ink.fill, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, 8)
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
                case .need, .answer: Text(item.title)
                }
            }
        }
        .padding(.horizontal, panel ? 22 : 19).padding(.vertical, panel ? 20 : 17)
        .frame(width: panel ? WorkPose.panelWidth : CardView.width, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }

    private var header: some View {
        HStack(spacing: 9) {
            HStack(spacing: 9) {
                WorkMark(item: item)
                Text(item.project).font(.system(size: 14, weight: .semibold)).lineLimit(1).truncationMode(.middle)
                Text(item.role).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                if item.phase == .cooking && !relay.paused && !preview {
                    Text(item.startedAt, style: .timer).monospacedDigit().foregroundStyle(.secondary).fixedSize()
                } else {
                    let elapsed = max(0, Int((item.finishedAt ?? .now).timeIntervalSince(item.startedAt)))
                    Text(String(format: "%d:%02d", elapsed / 60, elapsed % 60))
                        .monospacedDigit().foregroundStyle(.secondary)
                }
            }
            .font(.system(size: 12, weight: .medium))
            .contentShape(Rectangle())
            .onTapGesture { if !panel { relay.open(item.id) } }
            CardClose { if panel { relay.close() } else { relay.fold(item.id) } }
        }
    }

    private func headline(_ text: String) -> some View {
        Text(text).font(.system(size: panel ? 21 : 19, weight: .semibold))
            .lineSpacing(1).fixedSize(horizontal: false, vertical: true)
    }

    private func caption(_ text: String) -> some View {
        Text(text).font(.system(size: 12, weight: .medium)).foregroundStyle(.secondary)
    }

    private var question: some View {
        Group {
            VStack(alignment: .leading, spacing: 8) {
                headline(item.title)
                Label(item.inPlace ? "Asked the session itself" : "Asked a read-only copy while the session was busy",
                      systemImage: item.inPlace ? "bubble.left" : "doc.on.doc")
                    .font(.system(size: 12.5)).foregroundStyle(.secondary)
            }
            Divider()
            if let answer = item.result {
                VStack(alignment: .leading, spacing: 7) {
                    Label("Answer", systemImage: "arrow.turn.down.right")
                        .font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
                    Text(answer).font(.system(size: 14)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                }
            } else {
                caption(item.phase == .failed ? "The session didn’t return an answer." : "Waiting for an answer…")
            }
        }
    }

    @ViewBuilder
    private var review: some View {
        if let verdict = item.verdict, item.phase == .needsYou {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    let badge = StageVerdictBadge(verdict: verdict, small: true)
                    if preview {
                        Label(badge.label, systemImage: badge.icon)
                            .font(.system(size: 11.5, weight: .semibold))
                            .padding(.horizontal, 9).padding(.vertical, 4)
                            .background(badge.tint.opacity(0.16), in: Capsule())
                    } else {
                        badge
                    }
                    caption(item.title).lineLimit(2)
                }
                headline(item.result ?? item.title)
            }
            if panel && !item.issues.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 13) {
                    caption(item.issues.count == 1 ? "1 issue" : "\(item.issues.count) issues")
                    ForEach(Array(item.issues.enumerated()), id: \.offset) { _, issue in
                        HStack(alignment: .top, spacing: 10) {
                            Circle().fill(issue.severity == "high" ? Color.red : Theme.needsDot)
                                .frame(width: 7, height: 7).padding(.top, 5)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(issue.what).font(.system(size: 13.5, weight: .semibold))
                                if !issue.fix.isEmpty {
                                    Text(issue.fix).font(.system(size: 13)).foregroundStyle(.secondary)
                                }
                                if !issue.where.isEmpty {
                                    Text(issue.where).font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(.secondary)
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
            HStack {
                headline(item.app ?? item.title)
                Spacer()
                if !item.steps.isEmpty {
                    caption("Step \(item.steps.count)" + (item.totalSteps.map { " of \($0)" } ?? ""))
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(item.steps.indices, id: \.self) { i in
                    let last = i == item.steps.count - 1
                    let active = last && item.phase == .cooking
                    HStack(spacing: 13) {
                        ZStack {
                            if !last {
                                Rectangle().fill(Ink.border).frame(width: 1.5, height: 22).offset(y: 20)
                            }
                            Circle().fill(active ? Color.blue.opacity(0.12) : Ink.fill).frame(width: 23, height: 23)
                            Image(systemName: active ? "circle.fill" : last && item.phase == .failed ? "xmark" : "checkmark")
                                .font(.system(size: active ? 9 : 10, weight: .bold))
                                .foregroundStyle(active ? Color.blue : .secondary)
                        }
                        Text(item.steps[i]).font(.system(size: 14, weight: active ? .semibold : .regular))
                            .foregroundStyle(active ? .primary : .secondary).lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 10).frame(height: 42)
                    .background {
                        if active {
                            Capsule().fill(Color.blue.opacity(0.06))
                            if !reduced && !relay.paused {
                                WorkLight(phase: preview ? 0.40 : nil, tint: .cyan).clipShape(Capsule())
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
