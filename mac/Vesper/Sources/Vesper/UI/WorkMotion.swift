import SwiftUI

enum WorkLevel { case chip, card, panel }

/// All coordinates are relative to the same upper trailing anchor. The glass
/// changes bounds, while its typography is laid out at the destination width.
struct WorkPose {
    static let chipSize = CGSize(width: 270, height: 40)
    static let panelWidth: CGFloat = 484
    /// Crisp corners, as the Core draws its boxes; a chip is only a little rounder than a panel.
    static let cornerRadius: CGFloat = 12
    var size = chipSize
    var x = 0.0
    var y = 0.0
    var glass = 1.0
    var label = 1.0
    var detail = 0.0
    var flare = 0.0
    var sweep: Double?
    var glow = 0.0

    static func rest(_ level: WorkLevel, height: CGFloat) -> Self {
        guard level != .chip else { return Self() }
        return Self(size: CGSize(width: level == .panel ? panelWidth : CardView.width, height: height),
                    label: 0, detail: 1)
    }

    func interpolate(to other: Self, _ fraction: Double) -> Self {
        func mix(_ a: Double, _ b: Double) -> Double { a + (b - a) * fraction }
        return WorkPose(size: CGSize(width: mix(size.width, other.size.width), height: mix(size.height, other.size.height)),
                        x: mix(x, other.x), y: mix(y, other.y), glass: mix(glass, other.glass),
                        label: mix(label, other.label), detail: mix(detail, other.detail),
                        flare: mix(flare, other.flare), glow: mix(glow, other.glow))
    }
}

/// Seconds, shared by the live SwiftUI surface and the offscreen renderer.
enum WorkMotion: String, CaseIterable {
    case birth, cook, fall, fold, expand, collapse, widen, glow, dissolve

    func duration(slot: Int = 0) -> Double {
        switch self {
        case .birth: 0.46
        case .cook: 3.8
        case .fall: CardMotion(slot: slot).landing
        case .fold: 0.36
        case .expand: 0.44
        case .collapse: 0.34
        case .widen: 0.36
        case .glow: 0.56
        case .dissolve: 0.38
        }
    }

    func sample(_ seconds: Double, from origin: WorkPose, to end: WorkPose,
                slot: Int = 0, reduced: Bool = false) -> WorkPose {
        func unit(_ t: Double) -> Double { min(1, max(0, t)) }
        func smooth(_ t: Double) -> Double {
            let a = unit(t)
            return a * a * (3 - 2 * a)
        }
        let u = unit(seconds / duration(slot: slot))
        if reduced {
            let t = smooth(seconds / CardMotion.reducedDuration)
            var p = self == .dissolve ? origin : end
            p.label = self == .birth ? end.label * t : origin.label * (1 - t) + end.label * t
            p.detail = origin.detail * (1 - t) + end.detail * t
            if self == .dissolve { p.glass = 1 - t }
            if self == .birth { p.glass = t }
            return p
        }
        switch self {
        case .birth, .dissolve:
            let out = self == .dissolve
            let t = out ? 1 - u : u
            let target = out ? origin : end
            let seed = WorkPose(size: CGSize(width: 18, height: 2), y: out ? -18 : -5, glass: 0, label: 0)
            var p = seed.interpolate(to: target, smooth((t - 0.12) / 0.76))
            p.x = -(target.size.width - p.size.width) * 0.34
            p.glass = smooth((t - 0.16) / 0.42)
            p.label = target.label * smooth((t - 0.62) / 0.36)
            p.detail = target.detail * smooth((t - 0.48) / 0.5)
            p.flare = smooth(t / 0.22) * (1 - smooth((t - 0.3) / 0.67))
            if out { p.y = -18 * smooth((u - 0.46) / 0.54) }
            return p
        case .fall:
            let drop = CardMotion(slot: slot)
            let t = unit((seconds - drop.delay) / drop.fall)
            var p = origin.interpolate(to: end, t * t)
            p.size.width = origin.size.width + (end.size.width - origin.size.width) * smooth(t / 0.7)
            // The leading edge accelerates down from the chip. After impact the
            // whole piece lifts eight points and settles, exactly as CardDrop.
            let lift = min(94, max(0, end.size.height - origin.size.height)) * (smooth(t) - t * t)
            p.size.height += lift
            p.y = t == 1 ? drop.offset(time: seconds, distance: end.size.height, reduced: false) : -lift
            p.label = origin.label * (1 - smooth(t / 0.44))
            p.detail = smooth((t - 0.66) / 0.34)
            let edge = (seconds - drop.delay - drop.fall + 0.015) / 0.225
            if (0...1).contains(edge) { p.sweep = edge }
            return p
        case .expand, .widen:
            // Normalized, slightly underdamped unit step, at rest at the end.
            func spring(_ t: Double) -> Double { 1 - exp(-7.6 * t) * (cos(5.2 * t) + 7.6 / 5.2 * sin(5.2 * t)) }
            var p = origin.interpolate(to: end, spring(u) / spring(1))
            if self == .expand {
                p.size.width = origin.size.width + (end.size.width - origin.size.width) * spring(unit(u / 0.68)) / spring(1)
            }
            p.label = origin.label * (1 - smooth(u / 0.30))
            p.detail = origin.detail + (1 - origin.detail) * smooth((u - 0.3) / 0.47)
            return p
        case .fold, .collapse:
            var p = origin.interpolate(to: end, smooth(u))
            // Release the content while its lines still fit, then tuck the sides in.
            p.size.width = origin.size.width + (end.size.width - origin.size.width) * smooth((u - 0.24) / 0.76)
            p.detail = origin.detail * (1 - smooth(u / 0.29))
            p.label = smooth((u - 0.54) / 0.46)
            p.glow = 0.32 * sin(.pi * u)
            return p
        case .glow:
            var p = end
            p.glow = sin(.pi * u)
            return p
        case .cook:
            var p = end
            p.sweep = u
            return p
        }
    }
}

/// Only this narrow highlight moves indefinitely. SwiftUI animates the transform
/// on the compositor. Removing it on sleep/lock or completion stops the repeat.
struct WorkLight: View {
    var phase: Double?
    var tint: Color = .white
    @State private var traversed = false

    var body: some View {
        GeometryReader { proxy in
            let w = proxy.size.width
            LinearGradient(colors: [.clear, tint.opacity(0.08), tint.opacity(0.26), .clear],
                           startPoint: .leading, endPoint: .trailing)
                .frame(width: w * 0.5)
                .offset(x: (phase ?? (traversed ? 1 : 0)) * w * 1.5 - w * 0.5)
        }
        .onAppear {
            guard phase == nil else { return }
            withAnimation(.linear(duration: WorkMotion.cook.duration()).repeatForever(autoreverses: false)) {
                traversed = true
            }
        }
        .allowsHitTesting(false).accessibilityHidden(true)
    }
}

struct WorkFlare: View {
    let pose: WorkPose
    var body: some View {
        if pose.flare > 0 {
            ZStack {
                Circle().fill(.radialGradient(colors: [Theme.text, Theme.teal.opacity(0.46), .clear],
                                              center: .center, startRadius: 0, endRadius: 34))
                    .frame(width: 72, height: 72).scaleEffect(x: 1.85, y: 0.72)
                Capsule().fill(.linearGradient(colors: [.clear, Theme.teal, Theme.text, Theme.text, Theme.teal, .clear],
                                               startPoint: .leading, endPoint: .trailing))
                    .frame(width: max(20, pose.size.width * 0.9), height: 2.4)
            }
            .opacity(pose.flare)
            .allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

/// A single persistent obsidian surface for all three levels. `tint` warms its edge (amber
/// while an agent waits on the user). The offline path skips the backdrop blur only.
struct WorkGlass<Label: View, Detail: View>: View {
    let pose: WorkPose
    let light: Bool
    let preview: Bool
    var tint: Color? = nil
    let label: Label
    let detail: Detail

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: min(WorkPose.cornerRadius, pose.size.height / 2), style: .continuous)
        Color.clear
            .frame(width: max(1, pose.size.width), height: max(1, pose.size.height))
            .obsidian(shape, tint: tint, ticks: pose.detail > 0.5 && tint != nil, offline: preview)
            .overlay {
                if light {
                    WorkLight(phase: preview ? pose.sweep ?? 0.47 : nil, tint: Theme.ice).clipShape(shape)
                }
                if pose.glow > 0 {
                    shape.strokeBorder(Theme.mint.opacity(pose.glow), lineWidth: 2)
                        .allowsHitTesting(false)
                    if pose.glow > 0.32 {
                        shape.fill(Theme.mint.opacity(0.32 * (pose.glow - 0.32))).allowsHitTesting(false)
                    }
                }
            }
            .overlay(alignment: .top) {
                if !light, let sweep = pose.sweep {
                    // A grazing reflection travels along just the landing edge.
                    // Limit the gradient to a three-point strip of pixels.
                    let x = 1.6 * sweep - 0.3
                    Capsule().fill(.linearGradient(colors: [.clear, Theme.teal, Theme.text, Theme.teal, .clear],
                                                   startPoint: UnitPoint(x: x - 0.27, y: 0.5),
                                                   endPoint: UnitPoint(x: x + 0.27, y: 0.5)))
                        .frame(height: 3).padding(.horizontal, 27).allowsHitTesting(false)
                }
            }
            .overlay(alignment: .topTrailing) {
                ZStack(alignment: .topTrailing) {
                    label.scaleEffect(min(1, pose.size.width / WorkPose.chipSize.width), anchor: .topTrailing)
                        .opacity(pose.label).allowsHitTesting(pose.label > 0.8).accessibilityHidden(pose.label < 0.8)
                    detail.visualEffect { [width = pose.size.width] view, geometry in
                        view.scaleEffect(min(1, width / max(1, geometry.size.width)), anchor: .topTrailing)
                    }
                    .opacity(pose.detail).allowsHitTesting(pose.detail > 0.8).accessibilityHidden(pose.detail < 0.8)
                }
                .frame(width: pose.size.width, height: pose.size.height, alignment: .topTrailing)
                .clipped()
            }
            .contentShape(shape)
            .opacity(pose.glass)
            .overlay { WorkFlare(pose: pose) }
            .offset(x: pose.x, y: pose.y)
    }
}

/// Keep the outgoing glass alive until SwiftUI finishes its removal transaction.
struct WorkDissolve: ViewModifier, Animatable {
    nonisolated var progress: Double
    nonisolated var animatableData: Double {
        get { progress }
        set { progress = newValue }
    }
    func body(content: Content) -> some View {
        content.environment(\.dissolving, progress)
    }
}

private enum DissolveKey: EnvironmentKey {
    static let defaultValue = 0.0
}

extension EnvironmentValues {
    var dissolving: Double {
        get { self[DissolveKey.self] }
        set { self[DissolveKey.self] = newValue }
    }
}
