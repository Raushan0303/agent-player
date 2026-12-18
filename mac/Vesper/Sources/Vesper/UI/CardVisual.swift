import SwiftUI

/// The short legend and the visual are a single unit between the ask and the actions.
struct CardVisual: View {
    let visual: NeedVisual
    let landing: Date
    let previewSinceLanding: Double?
    private var accent: Color { Theme.teal }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            switch visual {
            case let .flow(title, nodes):
                heading(title, detail: nodes.firstIndex { $0.state == .now }.map { "Step \($0 + 1) of \(nodes.count)" })
                FlowDiagram(nodes: nodes, accent: accent, landing: landing, previewSinceLanding: previewSinceLanding)
            case let .choice(title, options):
                heading(title)
                HStack(alignment: .top, spacing: 7) {
                    ForEach(options.indices, id: \.self) { index in
                        option(options[index], compact: options.count == 3)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            case let .numbers(title, metrics):
                heading(title)
                let count = metrics.count == 4 ? 2 : metrics.count
                VStack(spacing: 7) {
                    ForEach(0..<(metrics.count / count), id: \.self) { row in
                        HStack(alignment: .top, spacing: 7) {
                            ForEach(0..<count, id: \.self) { column in
                                metric(metrics[row * count + column])
                            }
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func heading(_ title: String, detail: String? = nil) -> some View {
        if !title.isEmpty || detail != nil {
            HStack(spacing: 8) {
                Text(title).lineLimit(1)
                Spacer(minLength: 0)
                if let detail { Text(detail).monospacedDigit().fixedSize() }
            }
            .coreLabel(9.5)
        }
    }

    private func option(_ option: NeedVisual.Option, compact: Bool) -> some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        return VStack(alignment: .leading, spacing: 5) {
            Text(option.label)
                .font(.jost(14.5, .regular)).foregroundStyle(Theme.text)
                .lineLimit(2).minimumScaleFactor(0.86)
            if !option.note.isEmpty {
                Text(option.note)
                    .font(.jost(12.5, .light))
                    .foregroundStyle(Theme.muted)
                    .lineSpacing(1).lineLimit(compact ? 5 : 3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if option.recommended {
                Spacer(minLength: 3)
                Text("Recommended").coreLabel(8.5, color: accent).lineLimit(1).minimumScaleFactor(0.8)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(compact ? 10 : 12)
        .background(option.recommended ? accent.opacity(0.06) : Theme.fill, in: shape)
        .overlay(shape.strokeBorder(option.recommended ? accent.opacity(0.45) : Theme.line, lineWidth: 0.8))
        .overlay { if option.recommended { CornerTicks(color: accent, length: 5, inset: 3) } }
        .accessibilityElement(children: .combine)
    }

    private func metric(_ metric: NeedVisual.Metric) -> some View {
        let format = FloatingPointFormatStyle<Double>.number.precision(.fractionLength(0...4))
        let isCurrency = ["$", "€", "£", "₹", "¥"].contains(metric.unit)
        let figure = (isCurrency ? metric.unit : "") + metric.value.formatted(format)
        let total = metric.max.map { " / " + (isCurrency ? metric.unit : "") + $0.formatted(format) } ?? ""
        let suffix = isCurrency || metric.unit.isEmpty ? "" : (metric.unit == "%" ? "%" : " " + metric.unit)
        return VStack(alignment: .leading, spacing: 5) {
            Text(metric.label).coreLabel(9.5).lineLimit(2)
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(figure).font(.jost(27, .light)).foregroundStyle(Theme.text)
                Text(total + suffix).font(.mono(11)).foregroundStyle(Theme.muted)
            }
            .monospacedDigit().lineLimit(1).minimumScaleFactor(0.55)
            if let maximum = metric.max {
                Spacer(minLength: 1)
                let fraction = min(1, max(0, metric.value / maximum))
                GeometryReader { proxy in
                    Rectangle().fill(Theme.line)
                    Rectangle().fill(accent).frame(width: proxy.size.width * fraction)
                        .shadow(color: accent.opacity(0.6), radius: 3)
                }
                .frame(height: 2).accessibilityHidden(true)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(12)
        .background(Theme.fill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
        .accessibilityElement(children: .combine)
    }
}

private struct FlowDiagram: View {
    let nodes: [NeedVisual.Node]
    let accent: Color
    let landing: Date
    let previewSinceLanding: Double?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var drawn = false

    private var columns: Int { nodes.count > 4 ? 3 : nodes.count }
    private let pitch: CGFloat = 74
    private let diameter: CGFloat = 20

    private func center(_ index: Int, in width: CGFloat) -> CGPoint {
        let row = index / columns
        let perRow = min(columns, nodes.count - row * columns)
        return CGPoint(x: (CGFloat(index % columns) + 0.5) * width / CGFloat(perRow),
                       y: diameter / 2 + CGFloat(row) * pitch)
    }

    /// Leave a gap at each marker, so hollow circles stay transparent over glass.
    /// The return runs in the space between label baselines and the next row.
    private func links(in width: CGFloat) -> Path {
        Path { path in
            for i in 1..<nodes.count {
                let from = center(i - 1, in: width)
                let to = center(i, in: width)
                let inset = diameter / 2 + 5
                path.move(to: CGPoint(x: from.x + inset, y: from.y))
                if i == columns {
                    let middle = to.y - 20
                    path.addArc(tangent1End: CGPoint(x: width, y: from.y),
                                tangent2End: CGPoint(x: width, y: middle), radius: 10)
                    path.addArc(tangent1End: CGPoint(x: width, y: middle),
                                tangent2End: CGPoint(x: 0, y: middle), radius: 10)
                    path.addArc(tangent1End: CGPoint(x: 0, y: middle),
                                tangent2End: CGPoint(x: 0, y: to.y), radius: 10)
                    path.addArc(tangent1End: CGPoint(x: 0, y: to.y),
                                tangent2End: to, radius: 10)
                }
                path.addLine(to: CGPoint(x: to.x - inset, y: to.y))
            }
        }
    }

    private var progress: CGFloat {
        if let previewSinceLanding { return min(1, max(0, previewSinceLanding / CardMotion.draw)) }
        return reduced || drawn ? 1 : 0
    }

    var body: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            links(in: width)
                .trim(from: 0, to: progress)
                .stroke(Theme.lineStrong, style: StrokeStyle(lineWidth: 1, lineCap: .round))
            ForEach(nodes.indices, id: \.self) { i in
                let point = center(i, in: width)
                let node = nodes[i]
                VStack(spacing: 6) {
                    marker(node.state)
                        .frame(width: diameter, height: diameter)
                    Text(node.label)
                        .font(.jost(12.5, node.state == .now ? .medium : .light))
                        .foregroundStyle(node.state == .todo ? Theme.muted : node.state == .now ? Theme.amber : Theme.text)
                        .multilineTextAlignment(.center).lineLimit(2)
                        .minimumScaleFactor(0.87)
                }
                .frame(width: width / CGFloat(columns) - 6, height: 55, alignment: .top)
                .position(x: point.x, y: point.y - diameter / 2 + 27.5)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(node.label), \(node.state.rawValue)")
            }
        }
        .frame(height: (nodes.count > columns ? pitch : 0) + 55)
        .padding(.horizontal, 12).padding(.top, 14).padding(.bottom, 6)
        .background(Theme.fill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Theme.line, lineWidth: 0.8))
        .onAppear {
            guard !reduced, previewSinceLanding == nil, !drawn else { return }
            withAnimation(.linear(duration: CardMotion.draw).delay(max(0, landing.timeIntervalSinceNow))) {
                drawn = true
            }
        }
    }

    @ViewBuilder
    private func marker(_ state: NeedVisual.Node.State) -> some View {
        switch state {
        case .done:
            Circle().fill(accent).frame(width: 14, height: 14)
                .overlay(Image(systemName: "checkmark").font(.system(size: 7.5, weight: .heavy)).foregroundStyle(Theme.bg))
                .shadow(color: accent.opacity(0.6), radius: 3)
        case .now:
            ZStack {
                if !reduced && previewSinceLanding == nil { Pulse().frame(width: diameter, height: diameter) }
                Rectangle().strokeBorder(Theme.amber, lineWidth: 1.4)
                    .frame(width: 13, height: 13).rotationEffect(.degrees(45))
                    .shadow(color: Theme.amber.opacity(0.7), radius: 5)
                Rectangle().fill(Theme.amber).frame(width: 4.5, height: 4.5).rotationEffect(.degrees(45))
            }
        case .todo:
            Circle().strokeBorder(Theme.muted.opacity(0.7), lineWidth: 1).frame(width: 11, height: 11)
        }
    }

    private struct Pulse: View {
        @State private var expanded = false
        var body: some View {
            Rectangle().stroke(Theme.amber, lineWidth: 1).rotationEffect(.degrees(45))
                .scaleEffect(expanded ? 1.72 : 1.05)
                .opacity(expanded ? 0 : 0.42)
                .onAppear {
                    withAnimation(.easeOut(duration: 1.2)) { expanded = true }
                }
        }
    }
}
