import AppKit
import SwiftUI

/// The dashboard's persona orb (web/brand/presence.svg, rasterized to orb.png) with the
/// same cream halo and motion as the web page: it breathes at rest, swells with your
/// voice, swirls while thinking or working and ripples while speaking.
struct PearlOrb: View {
    static let image: NSImage? = Bundle.main.image(forResource: "orb")

    let state: OrbState
    let image: NSImage
    private let size: CGFloat = 54

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 60, paused: !state.visible)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let breath = 0.5 - 0.5 * cos(2 * .pi * t / 6.8)
            let level = Double(min(1, max(0, state.level)))
            let busy = state.phase == .thinking || state.phase == .working
            ZStack {
                halo(breath: breath, level: level)
                if busy { orbit(t) }
                if state.phase == .speaking { ripple(t) }
                Image(nsImage: image)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: size, height: size)
                    .rotationEffect(.degrees(busy ? (t * 45).truncatingRemainder(dividingBy: 360) : 0))
                    .shadow(color: Color(red: 0.2, green: 0.12, blue: 0.24).opacity(0.25), radius: 6, y: 3)
                    .scaleEffect(1 + 0.035 * breath + (state.phase == .listening ? 0.12 * level : 0))
                    .offset(y: -0.03 * size * breath)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .scaleEffect(state.visible ? 1 : 0.25)
        .opacity(state.visible ? 1 : 0)
        .blur(radius: state.visible ? 0 : 6)
        .animation(state.visible ? .spring(response: 0.5, dampingFraction: 0.64) : .easeIn(duration: 0.3),
                   value: state.visible)
        .accessibilityLabel("Vesper, \(state.label)")
    }

    /// `.aura::before` from vesper.css: a cream light that shimmers with the breath.
    private func halo(breath: Double, level: Double) -> some View {
        let cream = Color(red: 1, green: 0.973, blue: 0.914)
        let blush = Color(red: 1, green: 0.855, blue: 0.808)
        return Circle()
            .fill(RadialGradient(stops: [
                .init(color: cream, location: 0.22),
                .init(color: Color(red: 1, green: 0.945, blue: 0.906).opacity(0.94), location: 0.41),
                .init(color: blush.opacity(0.52), location: 0.54),
                .init(color: blush.opacity(0.22), location: 0.71),
                .init(color: blush.opacity(0), location: 1)
            ], center: .center, startRadius: 0, endRadius: 52))
            .frame(width: 104, height: 104)
            .scaleEffect(1 + 0.1 * breath + 0.08 * level)
            .opacity(min(1, 0.72 + 0.2 * (1 - breath) + 0.3 * level))
    }

    /// The thinking ring: two bright arcs circling the glass.
    private func orbit(_ t: TimeInterval) -> some View {
        let angle = Angle.degrees((t / 1.9 * 360).truncatingRemainder(dividingBy: 360))
        return ZStack {
            Circle().trim(from: 0, to: 0.2)
                .stroke(.white, style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
            Circle().trim(from: 0.5, to: 0.7)
                .stroke(Color(red: 1, green: 0.925, blue: 0.886), style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
        }
        .frame(width: size + 7, height: size + 7)
        .rotationEffect(angle)
        .shadow(color: .white.opacity(0.8), radius: 3)
    }

    /// The speaking ripple: a ring that grows out of the glass and fades.
    private func ripple(_ t: TimeInterval) -> some View {
        let progress = (t / 1.45).truncatingRemainder(dividingBy: 1)
        return Circle()
            .stroke(.white, lineWidth: 1)
            .frame(width: size, height: size)
            .scaleEffect(0.98 + 0.47 * progress)
            .opacity(0.9 * (1 - progress))
            .shadow(color: .white, radius: 4)
    }
}

/// `Vesper --snapshot-orb out.png`: the orb in each phase over a light and a dark desktop.
enum OrbSnapshot {
    @MainActor
    static func write(to path: String) -> Bool {
        guard let image = PearlOrb.image else { return false }
        let phases: [Phase] = [.idle, .listening, .thinking, .speaking]
        let tiles = HStack(spacing: 0) {
            ForEach([Color(white: 0.93), Color(red: 0.11, green: 0.1, blue: 0.14)], id: \.self) { backdrop in
                ForEach(phases, id: \.self) { phase in
                    let state = OrbState()
                    let _ = { state.visible = true; state.phase = phase; state.level = phase == .listening ? 0.6 : 0 }()
                    PearlOrb(state: state, image: image).frame(width: 120, height: 120).background(backdrop)
                }
            }
        }
        let renderer = ImageRenderer(content: tiles)
        renderer.scale = 2
        guard let cg = renderer.cgImage else { return false }
        let rep = NSBitmapImageRep(cgImage: cg)
        guard let data = rep.representation(using: .png, properties: [:]) else { return false }
        return (try? data.write(to: URL(fileURLWithPath: path))) != nil
    }
}
