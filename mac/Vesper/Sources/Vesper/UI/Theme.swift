import AppKit
import CoreText
import SwiftUI

/// Vesper Core's look, shared with the dashboard (web/core/core.css): an obsidian ground, hairline
/// edges, light Jost type with mono labels, teal for work in motion and amber for "needs you".
enum Theme {
    private static func hex(_ code: Int, _ alpha: Double = 1) -> Color {
        Color(red: Double((code >> 16) & 255) / 255, green: Double((code >> 8) & 255) / 255,
              blue: Double(code & 255) / 255, opacity: alpha)
    }

    // The ground and the type on it.
    static let bg = hex(0x05070b)
    static let surface = hex(0x090c12)
    static let raised = hex(0x0f141c)
    static let text = hex(0xf4f1ea)
    static let body = hex(0xd5dbe3)
    static let muted = hex(0x94a3b8)
    static let dim = hex(0x5b6779)
    static let line = hex(0x94a3b8, 0.16)
    static let lineStrong = hex(0x94a3b8, 0.30)
    static let fill = hex(0x94a3b8, 0.06)

    // Signals.
    static let teal = hex(0x2dd4bf)
    static let tealSoft = hex(0x5eead4)
    static let tealDeep = hex(0x0f766e)
    static let amber = hex(0xf59e0b)
    static let amberSoft = hex(0xfbbf24)
    static let rose = hex(0xfb7185)

    // The older names, kept so every surface reads the same palette.
    static let ice = teal
    static let iris = hex(0xc7d2fe)
    static let apricot = amber
    static let mint = tealSoft
    static let needsDot = amber
    static let rim = [teal, text, tealSoft, amber, text, teal]

    /// A project's mark: no rainbow avatars, one quiet slate so signals stay the only colour.
    static func avatar(_ name: String) -> Color { hex(0x1b2330) }
}

// MARK: - Type

/// Jost and JetBrains Mono ship inside Vesper.app (Resources/Fonts, SIL OFL). Outside the bundle
/// (the self-test binary) the system fonts stand in.
enum Typeface {
    @MainActor private static var registered = false
    nonisolated(unsafe) private static var available = false

    @MainActor
    static func register() {
        guard !registered else { return }
        registered = true
        var urls = Bundle.main.urls(forResourcesWithExtension: "ttf", subdirectory: "Fonts") ?? []
        // Snapshots run the bare binary: `VESPER_FONTS=Resources/Fonts` points it at the package's copy.
        if urls.isEmpty, let folder = ProcessInfo.processInfo.environment["VESPER_FONTS"],
           let names = try? FileManager.default.contentsOfDirectory(atPath: folder) {
            urls = names.filter { $0.hasSuffix(".ttf") }.map { URL(fileURLWithPath: folder).appendingPathComponent($0) }
        }
        var loaded = 0
        for url in urls where CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil) { loaded += 1 }
        available = loaded > 0 || NSFont(name: "Jost-Regular", size: 12) != nil
    }

    static func sans(_ size: CGFloat, _ weight: Font.Weight) -> Font {
        guard available else { return .system(size: size, weight: weight) }
        let name = switch weight {
        case .ultraLight, .thin, .light: "Jost-Light"
        case .medium: "Jost-Medium"
        case .semibold, .bold, .heavy, .black: "Jost-SemiBold"
        default: "Jost-Regular"
        }
        return .custom(name, fixedSize: size)
    }

    static func mono(_ size: CGFloat, _ weight: Font.Weight) -> Font {
        guard available else { return .system(size: size, weight: weight, design: .monospaced) }
        let name = switch weight {
        case .medium: "JetBrainsMono-Medium"
        case .semibold, .bold, .heavy, .black: "JetBrainsMono-SemiBold"
        default: "JetBrainsMono-Regular"
        }
        return .custom(name, fixedSize: size)
    }
}

extension Font {
    /// Jost, the Core's sans. Light by default, as the dashboard sets it.
    static func jost(_ size: CGFloat, _ weight: Font.Weight = .light) -> Font { Typeface.sans(size, weight) }
    /// JetBrains Mono for codes, counts and the status line.
    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font { Typeface.mono(size, weight) }
}

// MARK: - Surfaces

/// Four small L marks just inside the corners: the Core's way of saying "this one is live".
struct CornerTicks: View {
    var color: Color = Theme.teal
    var length: CGFloat = 7
    var inset: CGFloat = 5

    var body: some View {
        Canvas { context, size in
            let l = length, i = inset
            var path = Path()
            let corners: [(CGFloat, CGFloat, CGFloat, CGFloat)] = [
                (i, i, 1, 1), (size.width - i, i, -1, 1),
                (i, size.height - i, 1, -1), (size.width - i, size.height - i, -1, -1)
            ]
            for (x, y, dx, dy) in corners {
                path.move(to: CGPoint(x: x + dx * l, y: y))
                path.addLine(to: CGPoint(x: x, y: y))
                path.addLine(to: CGPoint(x: x, y: y + dy * l))
            }
            context.stroke(path, with: .color(color), lineWidth: 1)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

extension View {
    /// An obsidian surface: near-black and nearly opaque, so whatever sits behind it never
    /// muddies the text, with a hairline edge, a faint top light and, when given, a tint that
    /// warms the edge (amber for a hand raised, teal for work in motion). `offline` is for
    /// ImageRenderer, which has no WindowServer backdrop to blur.
    func obsidian<S: InsettableShape>(_ shape: S, tint: Color? = nil, ticks: Bool = false,
                                      opacity: Double = 0.95, offline: Bool = false) -> some View {
        self
            .background {
                ZStack {
                    if !offline { Rectangle().fill(.ultraThinMaterial) }
                    Theme.surface.opacity(offline ? 1 : opacity)
                    LinearGradient(colors: [.white.opacity(0.05), .clear], startPoint: .top,
                                   endPoint: UnitPoint(x: 0.5, y: 0.35))
                    if let tint {
                        RadialGradient(colors: [tint.opacity(0.12), .clear], center: .topLeading,
                                       startRadius: 0, endRadius: 320)
                    }
                }
                .clipShape(shape)
                .shadow(color: .black.opacity(0.55), radius: 22, y: 10)
            }
            .overlay {
                shape.strokeBorder(tint.map { $0.opacity(0.42) } ?? Theme.line, lineWidth: 0.8)
                    .allowsHitTesting(false)
            }
            .overlay {
                if ticks { CornerTicks(color: tint ?? Theme.teal) }
            }
    }

    /// The older name for a Vesper surface, now obsidian.
    func vesperGlass<S: InsettableShape>(_ shape: S, strength: Double = 0.95) -> some View {
        obsidian(shape, opacity: strength)
    }

    /// Mono, spaced, upper case: the Core's labels ("NEEDS YOU", "STEP 2 OF 5").
    func coreLabel(_ size: CGFloat = 10.5, color: Color = Theme.muted) -> some View {
        self.font(.mono(size)).kerning(size * 0.08).textCase(.uppercase).foregroundStyle(color)
    }
}

/// Buttons the way the dashboard draws them: a cream pill for the one thing to do, hairline
/// for the rest. `tint` gives a filled button another signal colour.
struct CoreButtonStyle: ButtonStyle {
    var primary = true
    var tint: Color? = nil
    var compact = false

    func makeBody(configuration: Configuration) -> some View {
        let fill = tint ?? Theme.text
        let shape = RoundedRectangle(cornerRadius: compact ? 7 : 9, style: .continuous)
        return configuration.label
            .font(.jost(compact ? 12.5 : 13.5, primary ? .medium : .regular))
            .foregroundStyle(primary ? Theme.bg : Theme.text)
            .padding(.horizontal, compact ? 11 : 14)
            .frame(minHeight: compact ? 28 : 35)
            .background(primary ? AnyShapeStyle(fill.opacity(configuration.isPressed ? 0.78 : 1))
                                : AnyShapeStyle(Color.white.opacity(configuration.isPressed ? 0.09 : 0.035)), in: shape)
            .overlay(shape.strokeBorder(primary ? .clear : Theme.lineStrong, lineWidth: 0.8))
            .contentShape(shape)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// The Core's state glyphs: a glowing teal dot for working, an amber diamond for "needs you",
/// a hollow ring for something to review, a slate dot for quiet.
struct StateGlyph: View {
    enum Kind { case working, needs, review, quiet, failed }
    let kind: Kind
    var size: CGFloat = 7

    var body: some View {
        switch kind {
        case .working:
            Circle().fill(Theme.teal).frame(width: size, height: size)
                .shadow(color: Theme.teal.opacity(0.8), radius: 4)
        case .needs:
            Rectangle().strokeBorder(Theme.amber, lineWidth: 1.2)
                .frame(width: size + 1, height: size + 1).rotationEffect(.degrees(45))
                .shadow(color: Theme.amber.opacity(0.7), radius: 4)
        case .review:
            Circle().strokeBorder(Theme.text, lineWidth: 1).frame(width: size + 1, height: size + 1)
        case .quiet:
            Circle().fill(Theme.dim).frame(width: size - 1, height: size - 1)
        case .failed:
            Circle().fill(Theme.rose).frame(width: size, height: size)
        }
    }
}

/// A project's short code, the way the Core's rail labels it ("UA" for user-apis).
enum ProjectCode {
    static func of(_ name: String) -> String {
        let parts = name.split { $0 == "-" || $0 == "_" || $0 == " " || $0 == "." }
        let letters = parts.prefix(2).compactMap(\.first).map(String.init).joined()
        let code = letters.count >= 2 ? letters : String(name.prefix(2))
        return code.isEmpty ? "··" : code.uppercased()
    }
}

// MARK: - State

enum Phase: String {
    case idle = "Idle", listening = "Listening", thinking = "Thinking"
    case speaking = "Speaking", working = "Working"

    var tint: Color {
        switch self {
        case .idle: Theme.muted
        case .listening: Theme.teal
        case .thinking: Theme.text
        case .speaking: Theme.tealSoft
        case .working: Theme.teal
        }
    }
}

@MainActor @Observable
final class OrbState {
    var phase: Phase = .idle
    var level: Float = 0
    var quiet = false
    var connected = false
    var hint = ""
    var visible = false
    var lingering = false
    /// A conversation is on: the mic streams until "so ja".
    var session = false
    var card: VesperCard?
    /// The user's own words under the orb: live as they speak (`heardDone` false), then the
    /// sentence Vesper took (`heardDone` true) for a moment. Never Vesper's words.
    var heard = ""
    var heardDone = false
    /// What Vesper just did about it, when it did it without a word ("Searched “x” · google.com").
    var did = ""
    /// Their words were heard but didn't seem meant for Vesper: kept, quietly, to join what comes next.
    var aside = false
    /// Fn is held over a text field in this app: the words will be typed there.
    var typingInto: String?
    /// A form the orb's particles hold for a moment (a raised hand when an agent needs the user,
    /// a check when something lands). Set with `flash(_:)`; nil returns the orb to its phase.
    var shape: OrbShape?
    @ObservationIgnored private var shapeClear: Task<Void, Never>?

    /// `defaults write in.vesper.mac captions -bool NO` hides them.
    static var captionsOn: Bool { UserDefaults.standard.object(forKey: "captions") as? Bool ?? true }

    func hear(_ text: String, done: Bool) {
        guard Self.captionsOn, let text = firstText(text) else { return }
        heard = text
        heardDone = done
        did = ""
        aside = false
    }

    func clearCaptions() {
        heard = ""
        heardDone = false
        did = ""
        aside = false
    }

    /// The particles gather into `shape` and hold it for `seconds`, then return to the phase's form.
    func flash(_ shape: OrbShape, seconds: Double = 2.4) {
        self.shape = shape
        shapeClear?.cancel()
        shapeClear = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            if self?.shape == shape { self?.shape = nil }
        }
    }

    var label: String {
        if !hint.isEmpty && phase == .idle { return "Vesper" }
        switch phase {
        case .idle: return lingering || session ? "Listening" : "Vesper"
        case .listening: return "Listening"
        case .thinking: return "Thinking"
        case .working: return "Working"
        case .speaking: return "Vesper"
        }
    }

    /// The pill's one word; nothing while Vesper speaks or rests (the orb says enough).
    var status: String? {
        if let app = typingInto, phase == .listening || phase == .thinking { return "Typing into \(app)" }
        return switch phase {
        case .listening: "Listening"
        case .thinking: "Thinking"
        case .working: "Working"
        case .idle: session ? "Listening" : nil
        case .speaking: nil
        }
    }
}
