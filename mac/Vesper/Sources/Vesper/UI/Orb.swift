import MetalKit
import SwiftUI

// MARK: - Liquid orb (Metal, compiled at runtime: the offline `metal` tool needs Xcode)

private enum OrbShader {
    static let source = """
    #include <metal_stdlib>
    using namespace metal;

    struct Uniforms { float time; float clock; float appear; float level; float swirl; float pad; float2 size; };
    struct Varyings { float4 position [[position]]; float2 uv; };

    vertex Varyings orb_vertex(uint id [[vertex_id]]) {
        float2 p = float2((id << 1) & 2, id & 2);
        Varyings out;
        out.position = float4(p * 2.0 - 1.0, 0.0, 1.0);
        out.uv = p * 2.0 - 1.0;
        return out;
    }

    static float hash(float3 p) {
        p = fract(p * 0.3183099 + 0.1);
        p *= 17.0;
        return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
    }

    static float noise(float3 x) {
        float3 i = floor(x);
        float3 f = fract(x);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(mix(hash(i), hash(i + float3(1, 0, 0)), f.x),
                       mix(hash(i + float3(0, 1, 0)), hash(i + float3(1, 1, 0)), f.x), f.y),
                   mix(mix(hash(i + float3(0, 0, 1)), hash(i + float3(1, 0, 1)), f.x),
                       mix(hash(i + float3(0, 1, 1)), hash(i + float3(1, 1, 1)), f.x), f.y), f.z);
    }

    static float fbm(float3 p) {
        float sum = 0.0, amp = 0.5;
        for (int i = 0; i < 4; i++) {
            sum += amp * noise(p);
            p = p * 2.03 + float3(1.7, 9.2, 3.1);
            amp *= 0.5;
        }
        return sum;
    }

    fragment float4 orb_fragment(Varyings in [[stage_in]], constant Uniforms& u [[buffer(0)]]) {
        const float3 deep   = float3(0.05, 0.06, 0.28);
        const float3 blue   = float3(0.16, 0.38, 1.00);
        const float3 violet = float3(0.56, 0.32, 1.00);
        const float3 rose   = float3(1.00, 0.46, 0.76);
        const float3 cyan   = float3(0.42, 0.96, 1.00);

        float2 p = in.uv;
        float appear = max(u.appear, 0.0);
        float radius = 0.50 * appear;
        float angle = atan2(p.y, p.x);
        float wobble = 0.020 * sin(angle * 3.0 + u.clock * 1.7) + 0.013 * sin(angle * 5.0 - u.clock * 2.3);
        wobble *= 0.5 + 2.6 * u.level + 1.2 * abs(1.0 - appear);
        float r = length(p);
        float edgeRadius = max(radius * (1.0 + wobble), 0.0001);
        float d = r / edgeRadius;

        float3 halo = mix(violet, cyan, 0.5 + 0.5 * sin(u.clock * 0.6));
        float glow = exp(-max(r - edgeRadius, 0.0) * 10.0) * (0.28 + 0.55 * u.level) * min(appear, 1.0);
        float aa = max(fwidth(d) * 1.5, 0.002);
        float inside = 1.0 - smoothstep(1.0 - aa, 1.0, d);
        if (inside <= 0.0) {
            float a = glow * 0.5;
            return float4(halo * a, a);
        }

        float z = sqrt(max(1.0 - d * d, 0.0));
        float3 n = float3(p / edgeRadius, z);
        float t = u.time;
        float spin = t * 0.30 + u.swirl * u.clock * 1.4;
        float c = cos(spin), s = sin(spin);
        float3 q = float3(n.x * c - n.y * s, n.x * s + n.y * c, n.z) * 1.7;
        float3 w = float3(fbm(q + float3(0.0, 0.0, t * 0.40)),
                          fbm(q + float3(5.2, 1.3, -t * 0.30)),
                          fbm(q + float3(2.1, 7.7, t * 0.22)));
        float f = fbm(q + 2.4 * w + float3(0.0, 0.0, t * 0.25));

        float3 col = mix(deep, blue, smoothstep(0.18, 0.55, f));
        col = mix(col, violet, smoothstep(0.42, 0.74, w.x));
        col = mix(col, rose, smoothstep(0.52, 0.86, w.y) * 0.85);
        col = mix(col, cyan, smoothstep(0.62, 0.95, f) * 0.75);

        float3 light = normalize(float3(-0.45, 0.55, 0.75));
        col *= 0.58 + 0.42 * max(dot(n, light), 0.0);
        float fresnel = pow(1.0 - z, 2.3);
        col += fresnel * mix(cyan, rose, 0.5 + 0.5 * sin(u.clock * 0.8)) * (0.6 + 0.9 * u.level);
        float3 h = normalize(light + float3(0.0, 0.0, 1.0));
        col += pow(max(dot(n, h), 0.0), 70.0) * 0.95;
        col += pow(max(dot(n, normalize(float3(0.5, -0.6, 0.6))), 0.0), 18.0) * 0.12 * cyan;

        float a = max(inside, glow * 0.5);
        float3 premultiplied = col * inside + halo * glow * 0.5 * (1.0 - inside);
        return float4(premultiplied, a);
    }
    """
}

private struct OrbUniforms {
    var time: Float = 0     // flow time, integrated so speed changes never jump
    var clock: Float = 0    // wall time for wobble and hue drift
    var appear: Float = 0
    var level: Float = 0
    var swirl: Float = 0
    var pad: Float = 0
    var size = SIMD2<Float>(0, 0)
}

@MainActor
final class LiquidOrbRenderer: NSObject, MTKViewDelegate {
    private let state: OrbState
    private let queue: MTLCommandQueue
    private let pipeline: MTLRenderPipelineState
    private var uniforms = OrbUniforms()
    private var last = CACurrentMediaTime()
    private var velocity: Float = 0
    private var flow: Float = 0.5
    var onHidden: () -> Void = {}

    init?(view: MTKView, state: OrbState) {
        guard let device = view.device,
              let queue = device.makeCommandQueue(),
              let library = try? device.makeLibrary(source: OrbShader.source, options: nil),
              let vertex = library.makeFunction(name: "orb_vertex"),
              let fragment = library.makeFunction(name: "orb_fragment") else { return nil }
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = vertex
        descriptor.fragmentFunction = fragment
        descriptor.colorAttachments[0].pixelFormat = view.colorPixelFormat
        guard let pipeline = try? device.makeRenderPipelineState(descriptor: descriptor) else { return nil }
        self.state = state
        self.queue = queue
        self.pipeline = pipeline
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
        let now = CACurrentMediaTime()
        let dt = Float(min(max(now - last, 0), 1.0 / 20))
        last = now
        step(dt)
        guard let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable,
              let buffer = queue.makeCommandBuffer(),
              let encoder = buffer.makeRenderCommandEncoder(descriptor: pass) else { return }
        uniforms.size = SIMD2(Float(view.drawableSize.width), Float(view.drawableSize.height))
        encoder.setRenderPipelineState(pipeline)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<OrbUniforms>.stride, index: 0)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.endEncoding()
        buffer.present(drawable)
        buffer.commit()
        if !state.visible && uniforms.appear < 0.015 && abs(velocity) < 0.05 {
            uniforms.appear = 0
            velocity = 0
            onHidden()
        }
    }

    // A spring for the reveal (slight liquid overshoot), exponential smoothing for the rest.
    private func step(_ dt: Float) {
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let target: Float = state.visible ? 1 : 0
        let stiffness: Float = 170, damping: Float = state.visible ? 15 : 26
        if reduce {
            uniforms.appear += (target - uniforms.appear) * (1 - exp(-dt / 0.12))
        } else {
            velocity += (stiffness * (target - uniforms.appear) - damping * velocity) * dt
            uniforms.appear += velocity * dt
        }
        let clock = uniforms.clock + dt
        var level = state.level
        if state.phase == .speaking {
            level = 0.32 + 0.22 * sin(clock * 9.1) * sin(clock * 3.7) + 0.08 * sin(clock * 17)
        }
        uniforms.level += (min(max(level, 0), 1) - uniforms.level) * (1 - exp(-dt / 0.08))
        let swirl: Float = state.phase == .thinking || state.phase == .working ? 1 : 0
        uniforms.swirl += (swirl - uniforms.swirl) * (1 - exp(-dt / 0.4))
        let speed: Float = switch state.phase {
        case .idle: state.lingering ? 0.8 : 0.5
        case .listening: 0.95
        case .thinking: 1.7
        case .working: 1.4
        case .speaking: 1.1
        }
        flow += (speed - flow) * (1 - exp(-dt / 0.5))
        uniforms.time += dt * (reduce ? 0.2 : flow)
        uniforms.clock = reduce ? uniforms.clock : clock
    }
}

/// The view placed in the orb panel: Metal when available, a MeshGradient otherwise.
@MainActor
enum LiquidOrb {
    static func make(state: OrbState) -> (view: NSView, renderer: LiquidOrbRenderer?, metal: MTKView?) {
        // The same pearl as the dashboard's persona. The Metal orb remains as a fallback.
        if let image = PearlOrb.image {
            let host = NSHostingView(rootView: PearlOrb(state: state, image: image))
            host.sizingOptions = []
            return (host, nil, nil)
        }
        let view = MTKView(frame: CGRect(x: 0, y: 0, width: 120, height: 120), device: MTLCreateSystemDefaultDevice())
        view.colorPixelFormat = .bgra8Unorm
        view.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        view.framebufferOnly = true
        view.preferredFramesPerSecond = 120
        view.enableSetNeedsDisplay = false
        view.isPaused = true
        view.wantsLayer = true
        view.layer?.isOpaque = false
        view.layer?.backgroundColor = .clear
        if let renderer = LiquidOrbRenderer(view: view, state: state) {
            view.delegate = renderer
            return (view, renderer, view)
        }
        let host = NSHostingView(rootView: MeshOrb(state: state))
        host.sizingOptions = []
        return (host, nil, nil)
    }
}

private struct MeshOrb: View {
    let state: OrbState

    var body: some View {
        TimelineView(.animation) { tick in
            let t = Float(tick.date.timeIntervalSinceReferenceDate)
            let wiggle = { (phase: Float) in 0.5 + 0.18 * sin(t * 0.9 + phase) }
            MeshGradient(width: 3, height: 3, points: [
                [0, 0], [wiggle(0), 0], [1, 0],
                [0, wiggle(1.3)], [wiggle(2.1), wiggle(2.9)], [1, wiggle(3.7)],
                [0, 1], [wiggle(4.4), 1], [1, 1]
            ], colors: [
                Color(red: 0.05, green: 0.06, blue: 0.28), Color(red: 0.16, green: 0.38, blue: 1), Color(red: 0.56, green: 0.32, blue: 1),
                Color(red: 0.16, green: 0.38, blue: 1), Color(red: 1, green: 0.46, blue: 0.76), Color(red: 0.42, green: 0.96, blue: 1),
                Color(red: 0.56, green: 0.32, blue: 1), Color(red: 0.05, green: 0.06, blue: 0.28), Color(red: 0.16, green: 0.38, blue: 1)
            ])
            .clipShape(Circle())
            .overlay(Circle().stroke(.white.opacity(0.35), lineWidth: 1))
            .frame(width: 60, height: 60)
            .scaleEffect(state.visible ? 1 : 0.6)
            .opacity(state.visible ? 1 : 0)
            .animation(.spring(response: 0.45, dampingFraction: 0.62), value: state.visible)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Status: one word under the orb, like Skydive's "Listening · Working"

/// A Liquid Glass capsule says what Vesper is doing in one word; a rare message ("WhatsApp nahi
/// kholta") comes as a small notification. Under it, the user's own words as they speak.
struct BriefingView: View {
    let state: OrbState

    var body: some View {
        let notice = state.hint
        let word = state.status
        VStack(spacing: 10) {
            ZStack(alignment: .top) {
                if !notice.isEmpty {
                    NoticeCard(text: notice)
                        .transition(.asymmetric(insertion: .scale(scale: 0.9, anchor: .top).combined(with: .opacity), removal: .opacity))
                } else if let word {
                    StatusCapsule(word: word, phase: state.phase)
                        .transition(.scale(scale: 0.85, anchor: .top).combined(with: .opacity))
                }
            }
            if !state.heard.isEmpty || !state.did.isEmpty {
                HeardCaption(text: state.heard, done: state.heardDone, did: state.did, aside: state.aside)
                    .transition(.asymmetric(insertion: .scale(scale: 0.96, anchor: .top).combined(with: .opacity),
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

/// What the user is saying, in one quiet capsule: soft while the words are coming (the newest
/// always in view, older ones slipping off the left), bright once Vesper has taken the sentence.
private struct HeardCaption: View {
    let text: String
    let done: Bool
    /// What Vesper did, a quieter line under their words.
    let did: String
    /// Heard, but not taken as a request: their words dim and a quiet line says so.
    var aside = false

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !text.isEmpty {
                HStack(alignment: .center, spacing: 10) {
                    if !done {
                        Image(systemName: "waveform")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Theme.ice)
                            .symbolEffect(.variableColor.iterative, options: .repeating)
                            .transition(.scale.combined(with: .opacity))
                    }
                    Text(text)
                        .font(.system(size: 15, weight: .medium, design: .rounded))
                        .foregroundStyle(.white.opacity(aside ? 0.45 : done ? 0.96 : 0.62))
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
                HStack(spacing: 6) {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 10, weight: .bold))
                    Text(did)
                        .font(.system(size: 12.5, weight: .medium, design: .rounded))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: 380, alignment: .leading)
                }
                .foregroundStyle(Theme.mint.opacity(0.9))
                .transition(.move(edge: .top).combined(with: .opacity))
            }
            if aside && did.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "ear")
                        .font(.system(size: 10, weight: .semibold))
                    Text("सुना, पर मेरे लिए नहीं लगा")
                        .font(.system(size: 12.5, weight: .medium, design: .rounded))
                        .lineLimit(1)
                }
                .foregroundStyle(.white.opacity(0.5))
                .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 11)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 21, style: .continuous))
        .shadow(color: .black.opacity(0.18), radius: 14, y: 6)
        .accessibilityElement(children: .combine)
    }
}

private struct StatusCapsule: View {
    let word: String
    let phase: Phase

    var body: some View {
        HStack(spacing: 7) {
            symbol
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(phase.tint)
                .frame(width: 16)
            Text(word)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white.opacity(0.92))
                .contentTransition(.opacity)
        }
        .padding(.horizontal, 14)
        .frame(height: 32)
        .glassEffect(.regular, in: Capsule())
        .fixedSize()
    }

    @ViewBuilder
    private var symbol: some View {
        switch phase {
        case .listening, .idle: Image(systemName: "waveform").symbolEffect(.variableColor.iterative, options: .repeating)
        case .thinking: Image(systemName: "sparkle").symbolEffect(.pulse, options: .repeating)
        case .working: Image(systemName: "circle.dotted").symbolEffect(.rotate, options: .repeating)
        case .speaking: Image(systemName: "speaker.wave.2.fill").symbolEffect(.variableColor.iterative, options: .repeating)
        }
    }
}

/// Like a notification banner: the orb as the app icon, "Vesper", one or two lines.
private struct NoticeCard: View {
    let text: String

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            Group {
                if let image = PearlOrb.image {
                    Image(nsImage: image).resizable().interpolation(.high)
                } else {
                    Circle().fill(Theme.iris.gradient)
                }
            }
            .frame(width: 30, height: 30)
            VStack(alignment: .leading, spacing: 2) {
                Text("Vesper")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.95))
                Text(text)
                    .font(.system(size: 13.5))
                    .foregroundStyle(.white.opacity(0.82))
                    .lineLimit(2)
                    .lineSpacing(1)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(width: 340)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}
