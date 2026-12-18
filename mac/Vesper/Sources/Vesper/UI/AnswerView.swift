import SwiftUI

/// The computer agent's answer, laid out to be taken in at a glance: a hero line, then the one
/// body the agent picked (facts, a timeline, figures, a comparison or steps), then what Vesper said.
struct AnswerView: View {
    let item: WorkItem
    let visual: AnswerVisual
    let panel: Bool
    let relay: CardRelay

    private let accent = Theme.teal

    var body: some View {
        VStack(alignment: .leading, spacing: panel ? 20 : 15) {
            hero
            content
            if let said = item.result, !said.isEmpty, panel {
                Hairline()
                Label {
                    Text(said).font(.jost(14, .light)).foregroundStyle(Theme.muted)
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
                .font(.system(size: panel ? 20 : 17, weight: .regular))
                .foregroundStyle(accent)
                .frame(width: panel ? 50 : 42, height: panel ? 50 : 42)
                .background(accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(accent.opacity(0.4), lineWidth: 0.8))
                .overlay(CornerTicks(color: accent, length: 5, inset: 3))
                .shadow(color: accent.opacity(0.25), radius: 10)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(visual.title).font(.jost(panel ? 30 : 23, .light)).foregroundStyle(Theme.text)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                if !visual.subtitle.isEmpty {
                    Text(visual.subtitle).font(.jost(14, .light)).foregroundStyle(Theme.muted)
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
            .background(Theme.fill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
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
                                Text(fact.label).coreLabel(9.5)
                                Text(fact.value).font(.jost(panel ? 18 : 15.5, .regular)).foregroundStyle(Theme.text)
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
                    Text(events[i].when).font(.mono(12.5, .medium)).monospacedDigit()
                        .foregroundStyle(accent).frame(width: 64, alignment: .trailing).padding(.top, 2)
                    VStack(spacing: 0) {
                        Group {
                            if i == events.count - 1 {
                                Circle().fill(accent).shadow(color: accent.opacity(0.8), radius: 4)
                            } else {
                                Circle().strokeBorder(accent.opacity(0.7), lineWidth: 1)
                            }
                        }
                        .frame(width: 8, height: 8).padding(.top, 6)
                        if i < events.count - 1 { Rectangle().fill(Theme.line).frame(width: 1).frame(maxHeight: .infinity) }
                    }
                    .frame(width: 10)
                    Text(events[i].what).font(.jost(15, .light)).foregroundStyle(Theme.body).padding(.bottom, 16)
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
                    Text(columns[c]).font(.jost(15, .regular)).foregroundStyle(Theme.text).lineLimit(2)
                }
            }
            .padding(.bottom, 9)
            ForEach(rows.indices, id: \.self) { r in
                Hairline().gridCellColumns(columns.count + 1)
                GridRow {
                    Text(rows[r].label).coreLabel(9.5)
                    ForEach(rows[r].values.indices, id: \.self) { c in
                        Text(rows[r].values[c]).font(.jost(14.5, .light)).foregroundStyle(Theme.body)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 10)
            }
        }
        .padding(14)
        .background(Theme.fill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
    }

    private func stepList(_ steps: [String]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(steps.indices, id: \.self) { i in
                HStack(alignment: .top, spacing: 12) {
                    Text(String(format: "%02d", i + 1)).font(.mono(10.5, .medium)).foregroundStyle(accent)
                        .frame(width: 26, height: 22)
                        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(accent.opacity(0.45), lineWidth: 0.8))
                    Text(steps[i]).font(.jost(15, .light)).foregroundStyle(Theme.body).padding(.top, 1)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
            }
        }
    }
}
