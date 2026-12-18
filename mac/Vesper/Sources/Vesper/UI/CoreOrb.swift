import AppKit
import MetalKit
import SwiftUI
import simd

/// Forms the orb's particles can hold. The phase picks one (a globe at rest, a ring that swells
/// with the voice while listening, a vortex while thinking, a lattice while working, a ripple while
/// speaking); a moment can ask for another: an I-beam while Fn types into a field, a raised hand
/// when an agent needs the user, a check when work lands. Any SF Symbol can become a form.
enum OrbShape: String, CaseIterable, Sendable {
    case globe, ear, vortex, lattice, ripple, caret, hand, check

    /// Faces the viewer instead of turning (a flat sign reads only from the front).
    var flat: Bool { self == .caret || self == .hand || self == .check }

    /// The form for what Vesper is doing right now.
    @MainActor
    static func current(_ state: OrbState) -> OrbShape {
        if let shape = state.shape { return shape }
        if state.typingInto != nil && (state.phase == .listening || state.phase == .thinking) { return .caret }
        return switch state.phase {
        case .idle: .globe
        case .listening: .ear
        case .thinking: .vortex
        case .working: .lattice
        case .speaking: .ripple
        }
    }
}

// MARK: - Forms (pure, so SelfTest can check them)

/// A small deterministic generator: the same form lays out the same way every launch.
struct OrbRandom {
    private var state: UInt64
    init(_ seed: UInt64) { state = seed &* 0x9E37_79B9_7F4A_7C15 | 1 }
    mutating func next() -> Float {
        state ^= state << 13
        state ^= state >> 7
        state ^= state << 17
        return Float(state >> 40) / Float(1 << 24)
    }
    mutating func range(_ low: Float, _ high: Float) -> Float { low + (high - low) * next() }
}

enum OrbForms {
    static let count = 1200

    /// Even points on a sphere (the golden-angle spiral).
    static func globe(_ n: Int, radius: Float = 1) -> [SIMD3<Float>] {
        let golden = Float.pi * (3 - sqrt(5))
        return (0..<n).map { i in
            let y = 1 - 2 * (Float(i) + 0.5) / Float(n)
            let r = sqrt(max(0, 1 - y * y))
            let a = golden * Float(i)
            return SIMD3(cos(a) * r, y, sin(a) * r) * radius
        }
    }

    /// Points along the edges of a cube, an inner octahedron, and a thin shell of dust.
    static func lattice(_ n: Int) -> [SIMD3<Float>] {
        var random = OrbRandom(7)
        var points: [SIMD3<Float>] = []
        let s: Float = 0.62
        let corners: [SIMD3<Float>] = [[-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
                                        [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s]]
        let edges = [(0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4), (0, 4), (1, 5), (2, 6), (3, 7)]
        let perEdge = n * 46 / 100 / edges.count
        for (a, b) in edges {
            for k in 0..<perEdge {
                let t = (Float(k) + random.next() * 0.6) / Float(perEdge)
                points.append(corners[a] + (corners[b] - corners[a]) * t)
            }
        }
        let o: Float = 0.5
        let tips: [SIMD3<Float>] = [[o, 0, 0], [-o, 0, 0], [0, o, 0], [0, -o, 0], [0, 0, o], [0, 0, -o]]
        let spokes = [(0, 2), (0, 3), (0, 4), (0, 5), (1, 2), (1, 3), (1, 4), (1, 5), (2, 4), (2, 5), (3, 4), (3, 5)]
        let perSpoke = n * 24 / 100 / spokes.count
        for (a, b) in spokes {
            for k in 0..<perSpoke {
                let t = (Float(k) + random.next()) / Float(perSpoke)
                points.append(tips[a] + (tips[b] - tips[a]) * t)
            }
        }
        let shell = globe(max(0, n - points.count), radius: 1.08)
        return Array((points + shell).prefix(n))
    }

    /// A text caret: a bar with short serifs, given a little thickness.
    static func caret(_ n: Int) -> [SIMD3<Float>] {
        var random = OrbRandom(11)
        return (0..<n).map { i in
            let pick = random.next()
            let jitter = SIMD3(random.range(-0.045, 0.045), random.range(-0.045, 0.045), random.range(-0.08, 0.08))
            if pick < 0.62 || i % 7 == 0 {
                return SIMD3(0, random.range(-0.86, 0.86), 0) + jitter
            }
            let top: Float = random.next() < 0.5 ? 0.9 : -0.9
            return SIMD3(random.range(-0.34, 0.34), top, 0) + jitter
        }
    }

    /// Points that fill an SF Symbol, laid flat facing the viewer, about two units across.
    @MainActor
    static func symbol(_ name: String, _ n: Int, weight: NSFont.Weight = .regular) -> [SIMD3<Float>]? {
        let side = 160
        let config = NSImage.SymbolConfiguration(pointSize: 118, weight: weight)
        guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(config),
              let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let size = image.size
        let fit = min(136 / max(size.width, 1), 136 / max(size.height, 1))
        let rect = NSRect(x: (CGFloat(side) - size.width * fit) / 2, y: (CGFloat(side) - size.height * fit) / 2,
                          width: size.width * fit, height: size.height * fit)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        image.draw(in: rect)
        NSGraphicsContext.restoreGraphicsState()
        guard let data = context.data else { return nil }
        let bytes = data.bindMemory(to: UInt8.self, capacity: side * side * 4)
        var filled: [SIMD2<Float>] = []
        for y in 0..<side {
            for x in 0..<side where bytes[(y * side + x) * 4 + 3] > 140 {
                // Bitmap rows run top to bottom; the orb's y points up.
                filled.append(SIMD2(Float(x) / Float(side) * 2 - 1, 1 - Float(y) / Float(side) * 2))
            }
        }
        guard !filled.isEmpty else { return nil }
        var random = OrbRandom(UInt64(name.utf8.reduce(5) { $0 &* 31 &+ UInt64($1) }))
        let pixel: Float = 2 / Float(side)
        return (0..<n).map { _ in
            let p = filled[Int(random.next() * Float(filled.count)) % filled.count]
            return SIMD3(p.x + random.range(-pixel, pixel), p.y + random.range(-pixel, pixel), random.range(-0.07, 0.07)) * 1.04
        }
    }

    /// The form's resting points, before any motion. Symbol forms fall back to the globe when
    /// the symbol is missing.
    @MainActor
    static func base(_ shape: OrbShape, _ n: Int = count) -> [SIMD3<Float>] {
        switch shape {
        case .globe, .ripple: return globe(n)
        case .ear:
            // Two thirds make a smaller globe; the rest are the ring's own (angle, height, radius).
            let inner = n * 64 / 100
            var random = OrbRandom(3)
            let ring = (0..<(n - inner)).map { i in
                SIMD3(Float(i) / Float(n - inner) * 2 * .pi, random.range(-0.05, 0.05), random.range(0, 1))
            }
            return globe(inner, radius: 0.74) + ring
        case .vortex:
            // (radius, starting angle, height): the spin is applied over time.
            var random = OrbRandom(5)
            return (0..<n).map { i in
                let arm = Float(i % 3) * 2 * .pi / 3
                let r = 0.18 + pow(random.next(), 0.8) * 1.0
                return SIMD3(r, arm + r * 2.4 + random.range(-0.35, 0.35), random.range(-0.05, 0.05) * (1.2 - r))
            }
        case .lattice: return lattice(n)
        case .caret: return caret(n)
        case .hand: return symbol("hand.raised.fill", n) ?? globe(n)
        case .check: return symbol("checkmark", n, weight: .heavy) ?? globe(n)
        }
    }
}

// MARK: - GPU layout (must match the shader)

private struct OrbParticle {
    var position: SIMD3<Float>
    var velocity: SIMD3<Float>
    var color: SIMD4<Float>
    var size: Float
    var pad0: Float = 0
    var pad1: SIMD2<Float> = .zero
}

private struct OrbFrame {
    var c0: SIMD4<Float>
    var c1: SIMD4<Float>
    var c2: SIMD4<Float>
    var viewport: SIMD2<Float>
    var radius: Float
    var distance: Float
    var pixel: Float
    var trail: Float
    var glow: Float
    /// How dark the lens behind the points is (0 hidden … 1).
    var well: Float
    var glowColor: SIMD4<Float>
}

private enum CoreOrbShader {
    static let source = """
    #include <metal_stdlib>
    using namespace metal;

    struct Particle { float3 position; float3 velocity; float4 color; float size; float pad0; float2 pad1; };
    struct Frame { float4 c0; float4 c1; float4 c2; float2 viewport; float radius; float distance;
                   float pixel; float trail; float glow; float well; float4 glowColor; };
    struct Out { float4 position [[position]]; float2 local; float length; float4 color; };

    static float3 turn(constant Frame& f, float3 p) { return f.c0.xyz * p.x + f.c1.xyz * p.y + f.c2.xyz * p.z; }

    vertex Out orb_particle(uint vid [[vertex_id]], uint iid [[instance_id]],
                            constant Particle* particles [[buffer(0)]], constant Frame& f [[buffer(1)]]) {
        Particle p = particles[iid];
        float3 now = turn(f, p.position);
        float3 was = turn(f, p.position - p.velocity * f.trail);
        float near = f.distance / max(f.distance - now.z, 0.2);
        float before = f.distance / max(f.distance - was.z, 0.2);
        float2 head = now.xy * near * f.radius;
        float2 tail = was.xy * before * f.radius;
        float2 along = head - tail;
        float stretch = min(length(along), 16.0 * f.pixel);
        float2 axis = stretch > 0.01 ? normalize(along) : float2(1.0, 0.0);
        float2 across = float2(-axis.y, axis.x);
        float radius = max(p.size * f.pixel * mix(0.75, 1.2, saturate(near - 0.6)), 0.6);
        float2 corner = float2((vid & 1) ? 1.0 : -1.0, (vid & 2) ? 1.0 : -1.0);
        float reach = corner.x > 0 ? radius : -(radius + stretch);
        float2 pixel = head + axis * reach + across * corner.y * radius;
        Out out;
        out.position = float4(pixel / (f.viewport * 0.5), 0.0, 1.0);
        out.local = float2(reach / radius, corner.y);
        out.length = stretch / radius;
        float depth = saturate((now.z + 1.4) / 2.8);
        out.color = float4(p.color.rgb, p.color.a * mix(0.22, 1.0, depth));
        return out;
    }

    fragment float4 orb_particle_fragment(Out in [[stage_in]]) {
        float x = in.local.x;
        float d = length(float2(x - clamp(x, -in.length, 0.0), in.local.y));
        float core = 1.0 - smoothstep(0.25, 1.0, d);
        float fade = 1.0 - 0.75 * saturate(-x / max(in.length, 0.001));
        float a = core * fade * in.color.a;
        return float4(in.color.rgb * a, a * 0.85);
    }

    struct HaloOut { float4 position [[position]]; float2 uv; };

    vertex HaloOut orb_halo(uint vid [[vertex_id]]) {
        float2 p = float2((vid << 1) & 2, vid & 2);
        HaloOut out;
        out.position = float4(p * 2.0 - 1.0, 0.0, 1.0);
        out.uv = p * 2.0 - 1.0;
        return out;
    }

    // The obsidian lens the points live in: it darkens whatever is behind the panel, so the light
    // reads on a white page as well as on a dark desktop. A hairline rim marks its edge.
    fragment float4 orb_well_fragment(HaloOut in [[stage_in]], constant Frame& f [[buffer(1)]]) {
        float2 pixel = in.uv * f.viewport * 0.5;
        float r = length(pixel) / max(f.radius, 1.0);
        float body = 1.0 - smoothstep(1.32, 1.78, r);
        float a = f.well * 0.9 * body;
        float3 ground = float3(0.020, 0.027, 0.043);
        float rim = exp(-pow((r - 1.5) / 0.022, 2.0)) * 0.22 * f.well;
        return float4(ground * a + f.glowColor.rgb * rim, a + rim * 0.5);
    }

    fragment float4 orb_halo_fragment(HaloOut in [[stage_in]], constant Frame& f [[buffer(1)]]) {
        float2 pixel = in.uv * f.viewport * 0.5;
        float r = length(pixel) / max(f.radius, 1.0);
        float a = f.glow * exp(-r * r * 1.15);
        return float4(f.glowColor.rgb * a, a * 0.6);
    }
    """
}

// MARK: - Renderer

/// The orb: a cloud of points that springs between forms. CPU physics at 120 Hz substeps, one
/// instanced draw of streaked points, additive light over whatever is behind the panel.
@MainActor
final class CoreOrbRenderer: NSObject, MTKViewDelegate {
    private let state: OrbState
    private let queue: MTLCommandQueue
    private let particlePipeline: MTLRenderPipelineState
    private let haloPipeline: MTLRenderPipelineState
    private let wellPipeline: MTLRenderPipelineState
    private var buffers: [MTLBuffer]
    private var slot = 0
    private let inFlight = DispatchSemaphore(value: 3)
    var onHidden: () -> Void = {}

    private let n = OrbForms.count
    private var position: [SIMD3<Float>]
    private var velocity: [SIMD3<Float>]
    private var color: [SIMD4<Float>]
    private var targetColor: [SIMD4<Float>]
    private var size: [Float]
    private var stiffness: [Float]
    private var seed: [Float]
    private var release: [Float]
    private var base: [SIMD3<Float>]
    private var previous: [SIMD3<Float>]
    private var forms: [OrbShape: [SIMD3<Float>]] = [:]

    private(set) var shape: OrbShape = .globe
    private var previousShape: OrbShape = .globe
    /// Snapshots and tests pin a form and a voice level.
    var forced: OrbShape?
    var forcedLevel: Float?

    private var time: Float = 0
    private var appear: Float = 0
    private var appearVelocity: Float = 0
    private var launched = false
    private var level: Float = 0
    private var swirl: Float = 0
    private var yaw: Float = 0.6
    private var tilt: Float = 0.32
    private var glow = SIMD4<Float>(0.18, 0.83, 0.75, 1)
    private var last = CACurrentMediaTime()

    init?(device: MTLDevice, pixelFormat: MTLPixelFormat, state: OrbState) {
        guard let queue = device.makeCommandQueue(),
              let library = try? device.makeLibrary(source: CoreOrbShader.source, options: nil),
              let particleVertex = library.makeFunction(name: "orb_particle"),
              let particleFragment = library.makeFunction(name: "orb_particle_fragment"),
              let haloVertex = library.makeFunction(name: "orb_halo"),
              let haloFragment = library.makeFunction(name: "orb_halo_fragment") else { return nil }
        func pipeline(_ vertex: MTLFunction, _ fragment: MTLFunction, additive: Bool = true) -> MTLRenderPipelineState? {
            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.vertexFunction = vertex
            descriptor.fragmentFunction = fragment
            guard let attachment = descriptor.colorAttachments[0] else { return nil }
            attachment.pixelFormat = pixelFormat
            attachment.isBlendingEnabled = true
            attachment.rgbBlendOperation = .add
            attachment.alphaBlendOperation = .add
            // Light adds up; coverage never passes one. The lens is laid over, premultiplied.
            attachment.sourceRGBBlendFactor = .one
            attachment.destinationRGBBlendFactor = additive ? .one : .oneMinusSourceAlpha
            attachment.sourceAlphaBlendFactor = .one
            attachment.destinationAlphaBlendFactor = .oneMinusSourceAlpha
            return try? device.makeRenderPipelineState(descriptor: descriptor)
        }
        guard let wellFragment = library.makeFunction(name: "orb_well_fragment"),
              let wellPipeline = pipeline(haloVertex, wellFragment, additive: false),
              let particlePipeline = pipeline(particleVertex, particleFragment),
              let haloPipeline = pipeline(haloVertex, haloFragment) else { return nil }
        let length = MemoryLayout<OrbParticle>.stride * OrbForms.count
        let buffers = (0..<3).compactMap { _ in device.makeBuffer(length: length, options: .storageModeShared) }
        guard buffers.count == 3 else { return nil }
        self.state = state
        self.queue = queue
        self.particlePipeline = particlePipeline
        self.haloPipeline = haloPipeline
        self.wellPipeline = wellPipeline
        self.buffers = buffers

        var random = OrbRandom(1)
        let globe = OrbForms.globe(OrbForms.count)
        position = globe
        velocity = Array(repeating: .zero, count: OrbForms.count)
        color = Array(repeating: SIMD4(0.18, 0.83, 0.75, 0), count: OrbForms.count)
        targetColor = color
        size = (0..<OrbForms.count).map { _ in random.range(0.5, 0.95) }
        stiffness = (0..<OrbForms.count).map { _ in random.range(0.8, 1.2) }
        seed = (0..<OrbForms.count).map { _ in random.next() }
        release = Array(repeating: 0, count: OrbForms.count)
        base = globe
        previous = globe
        super.init()
        forms[.globe] = globe
        paint(.globe)
    }

    // MARK: MTKViewDelegate

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
        let now = CACurrentMediaTime()
        let dt = Float(min(max(now - last, 0), 1.0 / 30))
        last = now
        advance(dt)
        if !state.visible && appear < 0.015 && abs(appearVelocity) < 0.05 {
            appear = 0
            appearVelocity = 0
            launched = false
            onHidden()
            return
        }
        guard let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable else { return }
        let scale = Float(view.window?.backingScaleFactor ?? 2)
        guard let buffer = encode(pass, size: view.drawableSize, scale: scale) else { return }
        buffer.present(drawable)
        buffer.commit()
    }

    // MARK: Drawing

    /// Encodes one frame into `pass`. The caller presents and commits.
    func encode(_ pass: MTLRenderPassDescriptor, size: CGSize, scale: Float) -> MTLCommandBuffer? {
        inFlight.wait()
        guard let commands = queue.makeCommandBuffer() else { inFlight.signal(); return nil }
        let semaphore = inFlight
        commands.addCompletedHandler { @Sendable _ in semaphore.signal() }
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        guard let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return commands }
        slot = (slot + 1) % buffers.count
        let target = buffers[slot]
        let particles = target.contents().bindMemory(to: OrbParticle.self, capacity: n)
        let fade = min(1, appear * 1.15)
        for i in 0..<n {
            var c = color[i]
            c.w *= fade
            particles[i] = OrbParticle(position: position[i], velocity: velocity[i], color: c, size: self.size[i])
        }
        var frame = frameUniforms(size: size, scale: scale)
        encoder.setRenderPipelineState(wellPipeline)
        encoder.setFragmentBytes(&frame, length: MemoryLayout<OrbFrame>.stride, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.setRenderPipelineState(haloPipeline)
        encoder.setFragmentBytes(&frame, length: MemoryLayout<OrbFrame>.stride, index: 1)
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
        encoder.setRenderPipelineState(particlePipeline)
        encoder.setVertexBuffer(target, offset: 0, index: 0)
        encoder.setVertexBytes(&frame, length: MemoryLayout<OrbFrame>.stride, index: 1)
        encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: n)
        encoder.endEncoding()
        return commands
    }

    private func frameUniforms(size: CGSize, scale: Float) -> OrbFrame {
        let cy = cos(yaw), sy = sin(yaw), ct = cos(tilt), st = sin(tilt)
        // Yaw about y, then tilt about x: columns of the combined rotation.
        let c0 = SIMD4<Float>(cy, st * sy, -ct * sy, 0)
        let c1 = SIMD4<Float>(0, ct, st, 0)
        let c2 = SIMD4<Float>(sy, -st * cy, ct * cy, 0)
        let points: Float = 25
        let breath = 0.06 + 0.05 * sin(time * 1.1) + 0.16 * level
        return OrbFrame(c0: c0, c1: c1, c2: c2,
                        viewport: SIMD2(Float(size.width), Float(size.height)),
                        radius: points * scale, distance: 3.4, pixel: scale, trail: 0.028,
                        glow: breath * min(1, appear), well: min(1, max(0, appear)), glowColor: glow)
    }

    // MARK: Physics

    func advance(_ dt: Float) {
        let wanted = forced ?? OrbShape.current(state)
        if wanted != shape { morph(to: wanted) }
        // A spring for the reveal (a little overshoot), as the panel opens.
        let goal: Float = state.visible || forced != nil ? 1 : 0
        if state.visible || forced != nil, !launched, appear < 0.05 { launch() }
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if reduce {
            appear += (goal - appear) * (1 - exp(-dt / 0.12))
        } else {
            appearVelocity += (150 * (goal - appear) - (goal > 0 ? 17 : 24) * appearVelocity) * dt
            appear += appearVelocity * dt
        }
        let heard = forcedLevel ?? state.level
        var voice = min(max(heard, 0), 1)
        if state.phase == .speaking && forcedLevel == nil {
            voice = 0.32 + 0.22 * sin(time * 9.1) * sin(time * 3.7) + 0.08 * sin(time * 17)
        }
        level += (voice - level) * (1 - exp(-dt / 0.08))
        time += dt
        turn(dt, reduce: reduce)
        let steps = max(1, Int((dt * 120).rounded(.up)))
        let h = dt / Float(steps)
        for _ in 0..<steps { integrate(h) }
        let blend = 1 - exp(-dt * 3.2)
        for i in 0..<n { color[i] += (targetColor[i] - color[i]) * blend }
        swirl *= exp(-dt * 1.6)
    }

    private func turn(_ dt: Float, reduce: Bool) {
        let speed: Float = switch shape {
        case .globe: state.lingering ? 0.55 : 0.32
        case .ear: 0.5
        case .vortex: 0.18
        case .lattice: 0.75
        case .ripple: 0.42
        case .caret, .hand, .check: 0
        }
        if shape.flat {
            let home = (yaw / (2 * .pi)).rounded() * 2 * .pi + 0.22 * sin(time * 0.9)
            yaw += (home - yaw) * (1 - exp(-dt * 3.5))
        } else {
            yaw += dt * (reduce ? speed * 0.2 : speed)
        }
        let wantTilt: Float = switch shape {
        case .vortex: 0.62
        case .caret, .hand, .check: 0.04
        case .lattice: 0.42
        default: 0.3
        }
        tilt += (wantTilt - tilt) * (1 - exp(-dt * 3))
    }

    /// Points burst in from far out and fall into the form, the dashboard's launch in small.
    private func launch() {
        launched = true
        var random = OrbRandom(UInt64(max(1, time * 1000)))
        for i in 0..<n {
            let direction = simd_normalize(SIMD3(random.range(-1, 1), random.range(-1, 1), random.range(-1, 1)) + 0.0001)
            position[i] = direction * random.range(1.6, 3.0)
            velocity[i] = direction * random.range(-4, -1.5) + SIMD3(random.range(-1, 1), random.range(-1, 1), random.range(-1, 1))
            color[i].w = 0
        }
        swirl = 2.2
    }

    private func morph(to next: OrbShape) {
        previous = (0..<n).map { target(of: $0, shape: shape, base: base) }
        previousShape = shape
        shape = next
        if forms[next] == nil { forms[next] = OrbForms.base(next, n) }
        base = forms[next] ?? base
        // A cascade: the form gathers from one side, not all at once.
        for i in 0..<n {
            let p = previous[i]
            release[i] = time + 0.28 * (0.5 + 0.5 * sin(atan2(p.z, p.x) + seed[i] * 0.8)) * (shape.flat ? 0.6 : 1)
        }
        swirl = max(swirl, next.flat ? 1.2 : 1.8)
        paint(next)
    }

    /// Target colours: teal light with cream sparks; amber for a hand; cream for the caret.
    private func paint(_ shape: OrbShape) {
        let teal = SIMD4<Float>(0.18, 0.83, 0.75, 1)
        let tealSoft = SIMD4<Float>(0.37, 0.92, 0.83, 1)
        let cream = SIMD4<Float>(0.96, 0.95, 0.92, 1)
        let amber = SIMD4<Float>(0.96, 0.62, 0.04, 1)
        let amberSoft = SIMD4<Float>(0.98, 0.75, 0.14, 1)
        for i in 0..<n {
            let s = seed[i]
            let bright = 0.55 + 0.45 * fract(s * 7.31)
            var c: SIMD4<Float>
            switch shape {
            case .globe, .ripple: c = s < 0.22 ? cream : teal
            case .ear: c = i >= n * 64 / 100 ? tealSoft : (s < 0.18 ? cream : teal)
            case .vortex: c = base[i].x < 0.45 ? cream : (s < 0.3 ? tealSoft : teal)
            case .lattice: c = i < n * 70 / 100 ? (s < 0.15 ? cream : teal) : SIMD4(0.55, 0.62, 0.7, 1)
            case .caret: c = s < 0.7 ? cream : tealSoft
            case .hand: c = s < 0.35 ? amberSoft : amber
            case .check: c = s < 0.3 ? cream : tealSoft
            }
            let dust = shape == .lattice && i >= n * 70 / 100
            c.w = (dust ? 0.26 : 0.78) * bright
            targetColor[i] = c
        }
        glow = shape == .hand ? amber : shape == .caret ? cream : teal
    }

    private func fract(_ x: Float) -> Float { x - x.rounded(.down) }

    /// Where particle `i` wants to be now in `shape`, from its resting point.
    private func target(of i: Int, shape: OrbShape, base: [SIMD3<Float>]) -> SIMD3<Float> {
        let b = base[i]
        switch shape {
        case .globe:
            return b * (1 + 0.025 * sin(time * 1.3 + seed[i] * 6.28))
        case .ear:
            let inner = n * 64 / 100
            guard i >= inner else { return b * (1 + 0.05 * level) }
            let angle = b.x + time * 0.35
            let wave = 0.6 + 0.4 * sin(b.x * 6 + time * 6.5)
            let r = 1.06 + 0.06 * b.z + 0.36 * level * wave
            return SIMD3(cos(angle) * r, b.y + 0.08 * level * sin(b.x * 9 - time * 8), sin(angle) * r)
        case .vortex:
            let r = b.x
            let angle = b.y + time * 1.7 / (r + 0.3)
            return SIMD3(cos(angle) * r, b.z + 0.04 * sin(angle * 3 + time), sin(angle) * r)
        case .ripple:
            let r = 1 + (0.05 + 0.14 * level) * sin(b.y * 7 - time * 7.5)
            return b * r
        case .lattice:
            return b * (1 + 0.02 * sin(time * 2 + b.y * 4))
        case .caret:
            return b
        case .hand, .check:
            return b * (1 + 0.02 * sin(time * 1.6))
        }
    }

    private func integrate(_ h: Float) {
        let scale = max(0, appear)
        let shrink: Float = state.visible || forced != nil ? 1 : max(0.05, scale)
        let flatTwist: Float = shape.flat ? 0.6 : 1
        for i in 0..<n {
            let goal = (time >= release[i] ? target(of: i, shape: shape, base: base) : previous[i]) * shrink
            var p = position[i]
            var v = velocity[i]
            let k = 46 * stiffness[i]
            var a = (goal - p) * k - v * 8.2
            if swirl > 0.01 {
                a += SIMD3(-p.z, 0, p.x) * swirl * 3.2 * flatTwist
            }
            v += a * h
            p += v * h
            position[i] = p
            velocity[i] = v
        }
    }
}

// MARK: - The view the orb panel holds

@MainActor
enum CoreOrb {
    static func make(state: OrbState) -> (view: NSView, renderer: CoreOrbRenderer?, metal: MTKView?) {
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
        view.setAccessibilityElement(true)
        view.setAccessibilityRole(.image)
        view.setAccessibilityLabel("Vesper")
        if let device = view.device, let renderer = CoreOrbRenderer(device: device, pixelFormat: view.colorPixelFormat, state: state) {
            view.delegate = renderer
            return (view, renderer, view)
        }
        // No Metal: a still dotted globe, so the orb is never missing.
        let host = NSHostingView(rootView: StillOrb(state: state))
        host.sizingOptions = []
        return (host, nil, nil)
    }
}

/// The fallback orb and the menu-bar mark: the same dotted globe, drawn once.
private struct StillOrb: View {
    let state: OrbState
    var body: some View {
        Image(nsImage: OrbGlyph.image(side: 64, color: NSColor(red: 0.18, green: 0.83, blue: 0.75, alpha: 1)))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .scaleEffect(state.visible ? 1 : 0.4)
            .opacity(state.visible ? 1 : 0)
            .animation(.spring(response: 0.45, dampingFraction: 0.7), value: state.visible)
    }
}

/// A small dotted globe for the menu bar (a template image) and the notice card, drawn once
/// into a bitmap so no lazy drawing handler ever runs off the main thread.
@MainActor
enum OrbGlyph {
    static func image(side: CGFloat, color: NSColor? = nil, template: Bool = false) -> NSImage {
        let scale: CGFloat = 2
        let pixels = Int(side * scale)
        let size = NSSize(width: side, height: side)
        guard let context = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: pixels * 4,
                                      space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return NSImage(size: size) }
        context.scaleBy(x: scale, y: scale)
        let points = OrbForms.globe(template ? 64 : 140)
        let yaw: Float = 0.7, tilt: Float = 0.38
        let radius = Float(side) * 0.4
        let ink = (color ?? .black).usingColorSpace(.deviceRGB) ?? .black
        for p in points {
            let x1 = p.x * cos(yaw) + p.z * sin(yaw)
            let z1 = -p.x * sin(yaw) + p.z * cos(yaw)
            let y2 = p.y * cos(tilt) - z1 * sin(tilt)
            let z2 = p.y * sin(tilt) + z1 * cos(tilt)
            let depth = CGFloat((z2 + 1) / 2)
            let dot = (template ? 1.0 : 0.7) + 0.9 * depth * side / 40
            context.setFillColor(red: ink.redComponent, green: ink.greenComponent, blue: ink.blueComponent,
                                 alpha: 0.25 + 0.75 * depth)
            let cx = side / 2 + CGFloat(x1 * radius), cy = side / 2 + CGFloat(y2 * radius)
            context.fillEllipse(in: CGRect(x: cx - dot / 2, y: cy - dot / 2, width: dot, height: dot))
        }
        guard let cg = context.makeImage() else { return NSImage(size: size) }
        let image = NSImage(cgImage: cg, size: size)
        image.isTemplate = template
        return image
    }
}

// MARK: - `Vesper --snapshot-orb out.png`

/// Every form, rendered offscreen after it settles, over the obsidian ground and over a light
/// desktop. No window, microphone or network.
enum OrbSnapshot {
    @MainActor
    static func write(to path: String) -> Bool {
        guard let device = MTLCreateSystemDefaultDevice() else { return false }
        let side = 240
        let shapes = OrbShape.allCases
        let state = OrbState()
        state.visible = true
        let backdrops: [(CGFloat, CGFloat, CGFloat)] = [(0.02, 0.027, 0.043), (0.86, 0.87, 0.89)]
        guard let canvas = CGContext(data: nil, width: side * shapes.count, height: side * backdrops.count,
                                     bitsPerComponent: 8, bytesPerRow: side * shapes.count * 4,
                                     space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
        for (row, backdrop) in backdrops.enumerated() {
            canvas.setFillColor(red: backdrop.0, green: backdrop.1, blue: backdrop.2, alpha: 1)
            canvas.fill(CGRect(x: 0, y: (backdrops.count - 1 - row) * side, width: side * shapes.count, height: side))
        }
        for (column, shape) in shapes.enumerated() {
            guard let renderer = CoreOrbRenderer(device: device, pixelFormat: .bgra8Unorm, state: state) else { return false }
            renderer.forced = shape
            renderer.forcedLevel = shape == .ear || shape == .ripple ? 0.6 : 0
            for _ in 0..<300 { renderer.advance(1.0 / 120) }
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: side, height: side,
                                                                      mipmapped: false)
            descriptor.usage = [.renderTarget]
            descriptor.storageMode = .managed
            guard let texture = device.makeTexture(descriptor: descriptor) else { return false }
            let pass = MTLRenderPassDescriptor()
            pass.colorAttachments[0].texture = texture
            pass.colorAttachments[0].storeAction = .store
            guard let commands = renderer.encode(pass, size: CGSize(width: side, height: side), scale: 2),
                  let blit = commands.makeBlitCommandEncoder() else { return false }
            blit.synchronize(resource: texture)
            blit.endEncoding()
            commands.commit()
            commands.waitUntilCompleted()
            var bytes = [UInt8](repeating: 0, count: side * side * 4)
            texture.getBytes(&bytes, bytesPerRow: side * 4, from: MTLRegionMake2D(0, 0, side, side), mipmapLevel: 0)
            // BGRA premultiplied → an RGBA image, laid over each backdrop.
            for i in stride(from: 0, to: bytes.count, by: 4) { bytes.swapAt(i, i + 2) }
            guard let provider = CGDataProvider(data: Data(bytes) as CFData),
                  let tile = CGImage(width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
                                     space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                                     provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
            else { return false }
            for row in 0..<backdrops.count {
                canvas.draw(tile, in: CGRect(x: column * side, y: (backdrops.count - 1 - row) * side, width: side, height: side))
            }
        }
        guard let image = canvas.makeImage(),
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { return false }
        return (try? data.write(to: URL(fileURLWithPath: path))) != nil
    }
}
