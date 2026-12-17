import SwiftUI

/// The computer agent's answer, laid out to be taken in at a glance: a hero line, then the one
/// body the agent picked (facts, a timeline, figures, a comparison or steps), then what Vesper said.
struct AnswerView: View {
    let item: WorkItem
    let visual: AnswerVisual
    let panel: Bool
    let relay: CardRelay

    private let accent = Color.indigo

    var body: some View {
        VStack(alignment: .leading, spacing: panel ? 20 : 15) {
            hero
            content
            if let said = item.result, !said.isEmpty, panel {
                Divider()
                Label {
                    Text(said).font(.system(size: 13.5)).foregroundStyle(.secondary)
                        .lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "waveform").font(.system(size: 12, weight: .semibold)).foregroundStyle(accent)
                }
            }
        }
    }

    private var hero: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: NSImage(systemSymbolName: visual.symbol, accessibilityDescription: nil) == nil ? "sparkles" : visual.symbol)
                .font(.system(size: panel ? 22 : 18, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: panel ? 50 : 42, height: panel ? 50 : 42)
                .background(LinearGradient(colors: [accent, Color.purple.opacity(0.85)], startPoint: .topLeading,
                                           endPoint: .bottomTrailing), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .shadow(color: accent.opacity(0.25), radius: 8, y: 3)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(visual.title).font(.system(size: panel ? 25 : 20, weight: .semibold))
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if !visual.subtitle.isEmpty {
                    Text(visual.subtitle).font(.system(size: 13.5)).foregroundStyle(.secondary)
                        .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 0)
            CardClose { if panel { relay.close() } else { relay.fold(item.id) } }
        }
    }

    @ViewBuilder private var content: some View {
        switch visual.body {
        case .facts(let facts): factGrid(facts)
        case .timeline(let events): timeline(events)
        case .numbers(let metrics):
            CardVisual(visual: .numbers(title: "", metrics: metrics), landing: .distantPast, previewSinceLanding: nil)
        case .compare(let columns, let rows): compare(columns, rows)
        case .steps(let steps): stepList(steps)
        }
    }

    private func tile<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        content()
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .padding(.horizontal, 14).padding(.vertical, 12)
            .background(Ink.fill, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous).strokeBorder(Ink.border, lineWidth: 0.8))
    }

    private func factGrid(_ facts: [AnswerVisual.Fact]) -> some View {
        let rows = stride(from: 0, to: facts.count, by: 2).map { Array(facts[$0..<min($0 + 2, facts.count)]) }
        return VStack(spacing: 8) {
            ForEach(rows.indices, id: \.self) { r in
                HStack(alignment: .top, spacing: 8) {
                    ForEach(rows[r].indices, id: \.self) { c in
                        let fact = rows[r][c]
                        tile {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(fact.label.uppercased()).font(.system(size: 10.5, weight: .semibold)).kerning(0.6)
                                    .foregroundStyle(.secondary)
                                Text(fact.value).font(.system(size: panel ? 17 : 15, weight: .semibold))
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func timeline(_ events: [AnswerVisual.Event]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(events.indices, id: \.self) { i in
                HStack(alignment: .top, spacing: 14) {
                    Text(events[i].when).font(.system(size: 13.5, weight: .bold)).monospacedDigit()
                        .foregroundStyle(accent).frame(width: 64, alignment: .trailing).padding(.top, 1)
                    VStack(spacing: 0) {
                        Circle().fill(i == events.count - 1 ? accent : accent.opacity(0.35)).frame(width: 10, height: 10)
                            .padding(.top, 4)
                        if i < events.count - 1 { Rectangle().fill(accent.opacity(0.22)).frame(width: 2).frame(maxHeight: .infinity) }
                    }
                    .frame(width: 10)
                    Text(events[i].what).font(.system(size: 14.5)).padding(.bottom, 16)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
            }
        }
    }

    private func compare(_ columns: [String], _ rows: [AnswerVisual.Row]) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 0) {
            GridRow {
                Color.clear.gridCellUnsizedAxes([.horizontal, .vertical])
                ForEach(columns.indices, id: \.self) { c in
                    Text(columns[c]).font(.system(size: 14, weight: .semibold)).lineLimit(2)
                }
            }
            .padding(.bottom, 9)
            ForEach(rows.indices, id: \.self) { r in
                Divider().gridCellColumns(columns.count + 1)
                GridRow {
                    Text(rows[r].label).font(.system(size: 12.5, weight: .medium)).foregroundStyle(.secondary)
                    ForEach(rows[r].values.indices, id: \.self) { c in
                        Text(rows[r].values[c]).font(.system(size: 14)).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 10)
            }
        }
        .padding(14)
        .background(Ink.fill, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
    }

    private func stepList(_ steps: [String]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(steps.indices, id: \.self) { i in
                HStack(alignment: .top, spacing: 12) {
                    Text("\(i + 1)").font(.system(size: 12.5, weight: .bold)).monospacedDigit().foregroundStyle(accent)
                        .frame(width: 24, height: 24).background(accent.opacity(0.12), in: Circle())
                    Text(steps[i]).font(.system(size: 14.5)).padding(.top, 2).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
            }
        }
    }
}
