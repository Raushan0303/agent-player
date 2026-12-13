import Accelerate
import Foundation

/// Silero VAD v5 (github.com/snakers4/silero-vad, MIT), the speech detector Pipecat uses, run
/// here with Accelerate: no ONNX runtime and no server. Each call scores 32 ms of 16 kHz audio
/// (512 samples) with the 64 samples before it as context, and carries the LSTM state to the
/// next call. The weights are the ONNX model's 16 kHz branch, written by scripts/silero_export.py;
/// `--vad-test` holds this port against onnxruntime's scores.
final class SileroModel {
    static let window = 512
    static let context = 64
    private static let floats = 309_633

    private struct Layer { let weights: [Float]; let bias: [Float]; let inputs: Int; let outputs: Int; let stride: Int }

    private let basis: [Float]       // STFT as a convolution: 258 × 256 (129 real rows, then 129 imaginary)
    private let layers: [Layer]      // four Conv1d(kernel 3, padding 1) + ReLU
    private let inputGates: [Float]  // LSTM cell, 512 × 128, gates in PyTorch's order i, f, g, o
    private let hiddenGates: [Float]
    private let gateBias: [Float]
    private let head: [Float]        // Conv1d(128 → 1, kernel 1) after a ReLU, then a sigmoid
    private let headBias: Float
    private var hidden = [Float](repeating: 0, count: 128)
    private var cell = [Float](repeating: 0, count: 128)
    private var past = [Float](repeating: 0, count: SileroModel.context)

    /// The weights in the app bundle, or in the source tree for a debug build run from `.build`.
    static var resource: URL? {
        if let url = Bundle.main.url(forResource: "silero_vad", withExtension: "bin") { return url }
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/silero_vad.bin")
        return FileManager.default.fileExists(atPath: source.path) ? source : nil
    }

    init?(url: URL) {
        guard let data = try? Data(contentsOf: url), data.count == Self.floats * 4 else { return nil }
        var all = [Float](repeating: 0, count: Self.floats)
        _ = all.withUnsafeMutableBytes { data.copyBytes(to: $0) }
        var at = 0
        func take(_ count: Int) -> [Float] {
            defer { at += count }
            return Array(all[at..<at + count])
        }
        basis = take(258 * 256)
        layers = [(129, 128, 1), (128, 64, 2), (64, 64, 2), (64, 128, 1)].map { inputs, outputs, stride in
            Layer(weights: take(outputs * inputs * 3), bias: take(outputs), inputs: inputs, outputs: outputs, stride: stride)
        }
        inputGates = take(512 * 128)
        hiddenGates = take(512 * 128)
        gateBias = zip(take(512), take(512)).map(+)
        head = take(128)
        headBias = take(1)[0]
    }

    func reset() {
        hidden = [Float](repeating: 0, count: 128)
        cell = [Float](repeating: 0, count: 128)
        past = [Float](repeating: 0, count: Self.context)
    }

    /// How sure the model is that `samples` (512, in -1…1) hold speech.
    func probability(_ samples: ArraySlice<Float>) -> Float {
        var x = past
        x.append(contentsOf: samples)
        past = Array(x.suffix(Self.context))
        let length = x.count // 576
        for offset in 0..<64 { x.append(x[length - 2 - offset]) } // reflection padding on the right: 640

        // Four 256-sample frames, 128 apart, through the STFT basis; then the magnitude of 129 bins.
        var frames = [Float](repeating: 0, count: 256 * 4)
        for frame in 0..<4 {
            for k in 0..<256 { frames[k * 4 + frame] = x[frame * 128 + k] }
        }
        var spectrum = [Float](repeating: 0, count: 258 * 4)
        vDSP_mmul(basis, 1, frames, 1, &spectrum, 1, 258, 4, 256)
        var features = [Float](repeating: 0, count: 129 * 4)
        for index in features.indices {
            let real = spectrum[index], imaginary = spectrum[129 * 4 + index]
            features[index] = (real * real + imaginary * imaginary).squareRoot()
        }
        var steps = 4
        for layer in layers { (features, steps) = Self.convolve(features, steps: steps, layer) }

        var fromInput = [Float](repeating: 0, count: 512), fromHidden = [Float](repeating: 0, count: 512)
        vDSP_mmul(inputGates, 1, features, 1, &fromInput, 1, 512, 1, 128)
        vDSP_mmul(hiddenGates, 1, hidden, 1, &fromHidden, 1, 512, 1, 128)
        var logit = headBias
        for unit in 0..<128 {
            func gate(_ block: Int) -> Float { gateBias[block * 128 + unit] + fromInput[block * 128 + unit] + fromHidden[block * 128 + unit] }
            cell[unit] = Self.sigmoid(gate(1)) * cell[unit] + Self.sigmoid(gate(0)) * tanh(gate(2))
            hidden[unit] = Self.sigmoid(gate(3)) * tanh(cell[unit])
            logit += head[unit] * max(hidden[unit], 0)
        }
        return Self.sigmoid(logit)
    }

    /// Conv1d with kernel 3 and padding 1, then ReLU. `input` is channels × steps, row-major.
    private static func convolve(_ input: [Float], steps: Int, _ layer: Layer) -> ([Float], Int) {
        let out = (steps - 1) / layer.stride + 1
        let rows = layer.inputs * 3
        var columns = [Float](repeating: 0, count: rows * out)
        for channel in 0..<layer.inputs {
            for k in 0..<3 {
                for step in 0..<out {
                    let source = step * layer.stride + k - 1
                    if source >= 0, source < steps { columns[(channel * 3 + k) * out + step] = input[channel * steps + source] }
                }
            }
        }
        var result = [Float](repeating: 0, count: layer.outputs * out)
        vDSP_mmul(layer.weights, 1, columns, 1, &result, 1, vDSP_Length(layer.outputs), vDSP_Length(out), vDSP_Length(rows))
        for channel in 0..<layer.outputs {
            for step in 0..<out { result[channel * out + step] = max(result[channel * out + step] + layer.bias[channel], 0) }
        }
        return (result, out)
    }

    private static func sigmoid(_ value: Float) -> Float { 1 / (1 + exp(-value)) }
}

/// Whether the user is speaking, decided as Pipecat's VAD decides it: Silero scores every 32 ms,
/// 0.2 s of windows at 0.7 or more starts speech and 0.2 s below it ends it (VADParams' defaults),
/// and the model's state is cleared every 2 s of clear non-speech (Pipecat's reset rule).
/// The mic feeds it on its capture queue; anyone may ask. Without the model file it knows nothing,
/// and every caller falls back to what it did before.
final class VoiceActivity: @unchecked Sendable {
    static let shared = VoiceActivity(model: SileroModel.resource.flatMap(SileroModel.init(url:)))
    static let confidence: Float = 0.7
    static let startWindows = 6 // 0.2 s
    static let stopWindows = 6
    private static let windowSeconds = Double(SileroModel.window) / 16_000

    enum State { case quiet, starting, speaking, stopping }

    private let lock = NSLock()
    private let model: SileroModel?
    private var samples: [Float] = []
    private var start = 0.0
    private var state = State.quiet
    private var count = 0
    private var scores: [(end: Double, score: Float)] = []
    private var last = -Double.infinity
    private var sinceReset = 0
    private var lowRun = 0

    init(model: SileroModel?) {
        self.model = model
        if model == nil { Log.note("vad: no Silero model, turns end on Deepgram's pauses alone") }
    }

    var available: Bool { model != nil }
    /// Host time at the end of the last window Silero scored as speech.
    var lastSpeech: Double { lock.withLock { last } }
    /// Talking now: Pipecat's SPEAKING, with its 0.2 s hang-over.
    var speaking: Bool { lock.withLock { state == .speaking || state == .stopping } }

    /// Whether Silero heard speech in at least `needed` of the windows that ended within `seconds`
    /// of `time`. Without the model nothing is known, so it never vetoes anything.
    func speech(near time: Double, seconds: Double = 0.25, needed: Int = 2, threshold: Float = 0.5) -> Bool {
        guard model != nil else { return true }
        return lock.withLock {
            scores.reversed().prefix(16).filter {
                $0.end > time - seconds && $0.end <= time + Self.windowSeconds && $0.score >= threshold
            }.count >= needed
        }
    }

    /// 16 kHz mono Int16 from the mic, on its capture queue.
    func hear(_ frame: AudioFrame) {
        guard let model else { return }
        lock.withLock {
            if samples.isEmpty || abs(frame.time - (start + Double(samples.count) / 16_000)) > 0.05 {
                samples.removeAll()
                start = frame.time
            }
            frame.data.withUnsafeBytes { raw in
                for index in 0..<raw.count / 2 {
                    samples.append(Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32768)
                }
            }
            while samples.count >= SileroModel.window {
                let score = model.probability(samples[0..<SileroModel.window])
                samples.removeFirst(SileroModel.window)
                start += Self.windowSeconds
                record(score, end: start)
            }
        }
    }

    /// A score from elsewhere (tests), as if Silero had given it for the window ending at `end`.
    func inject(_ score: Float, end: Double) {
        lock.withLock { record(score, end: end) }
    }

    private func record(_ score: Float, end: Double) {
        let wasQuiet = state == .quiet
        scores.append((end, score))
        if scores.count > 64 { scores.removeFirst(scores.count - 64) }
        let voiced = score >= Self.confidence
        if voiced { last = end }
        switch (state, voiced) {
        case (.quiet, true): state = .starting; count = 1
        case (.starting, true): count += 1
        case (.stopping, true): state = .speaking; count = 0
        case (.starting, false): state = .quiet; count = 0
        case (.speaking, false): state = .stopping; count = 1
        case (.stopping, false): count += 1
        default: break
        }
        if state == .starting, count >= Self.startWindows { state = .speaking; count = 0 }
        if state == .stopping, count >= Self.stopWindows { state = .quiet; count = 0 }
        sinceReset += 1
        lowRun = score < 0.1 ? lowRun + 1 : 0
        if Double(sinceReset) * Self.windowSeconds >= 2, wasQuiet, lowRun >= 5 {
            model?.reset()
            sinceReset = 0
        }
    }
}

/// `Vesper --vad-test audio.raw scores.txt`: Silero over 16 kHz mono Int16 audio, against the
/// scores onnxruntime gave for the same audio (one per 512-sample window, context carried).
enum SileroCheck {
    static func run(_ arguments: [String]) -> Bool {
        guard let index = arguments.firstIndex(of: "--vad-test"), index + 2 < arguments.count,
              let url = SileroModel.resource, let model = SileroModel(url: url),
              let audio = FileManager.default.contents(atPath: arguments[index + 1]),
              let text = try? String(contentsOfFile: arguments[index + 2], encoding: .utf8) else {
            print("usage: Vesper --vad-test audio.raw scores.txt (and Resources/silero_vad.bin)")
            return false
        }
        let expected = text.split(whereSeparator: \.isNewline).compactMap { Float($0) }
        let samples: [Float] = audio.withUnsafeBytes { raw in
            (0..<raw.count / 2).map { Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self))) / 32768 }
        }
        var worst: Float = 0, speech = 0
        let began = ProcessInfo.processInfo.systemUptime
        let windows = min(expected.count, samples.count / SileroModel.window)
        for window in 0..<windows {
            let score = model.probability(samples[window * SileroModel.window..<(window + 1) * SileroModel.window])
            worst = max(worst, abs(score - expected[window]))
            if score >= VoiceActivity.confidence { speech += 1 }
        }
        let elapsed = ProcessInfo.processInfo.systemUptime - began
        if arguments.contains("--turns") {
            // Where turns would end: Silero quiet for VoiceInput.endQuiet after speech.
            let vad = VoiceActivity(model: SileroModel(url: url))
            var talking = false, from = 0.0, turns: [String] = []
            for window in 0..<samples.count / SileroModel.window {
                let end = Double(window + 1) * 0.032
                let frame = samples[window * SileroModel.window..<(window + 1) * SileroModel.window]
                let data = Data(frame.flatMap { value -> [UInt8] in
                    let int = Int16(max(-1, min(1, value)) * 32767).littleEndian
                    return [UInt8(truncatingIfNeeded: int), UInt8(truncatingIfNeeded: int >> 8)]
                })
                vad.hear(AudioFrame(data: data, time: end - 0.032, rms: 0))
                if !talking, vad.speaking { talking = true; from = vad.lastSpeech - 0.2 }
                if talking, end - vad.lastSpeech >= VoiceInput.endQuiet {
                    talking = false
                    turns.append(String(format: "%.2f–%.2f s", max(0, from), vad.lastSpeech))
                }
            }
            print("turns: " + turns.joined(separator: ", "))
        }
        print(String(format: "%d windows, %d speech, largest difference from onnxruntime %.6f, %.3f ms a window",
                     windows, speech, worst, elapsed * 1000 / Double(max(windows, 1))))
        return windows > 0 && worst < 0.001
    }
}
