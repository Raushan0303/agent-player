import CoreML
import Foundation

/// Pipecat's end-of-turn model (Smart Turn v3.2, BSD 2-Clause), as Pipecat runs it: at 0.2 s of
/// silence it hears the last 8 s of the utterance (intonation, the last words) and says how likely
/// the turn is finished. The Whisper log-mel front end is inside the Core ML model
/// (scripts/smartturn_convert.py), checked against the official ONNX model to 0.000.
/// About 5–15 ms a check once warm; the first prediction compiles for ~2.6 s, so `warm` runs at launch.
final class SmartTurn: @unchecked Sendable {
    static let shared = SmartTurn()
    static let rate = 16_000
    static let window = 8 * rate
    /// Pipecat's threshold.
    static let finished = 0.5

    private let model: MLModel?
    private let lock = NSLock()

    /// The compiled model in the app bundle, or in the source tree for a debug build run from `.build`.
    static var resource: URL? {
        if let url = Bundle.main.url(forResource: "SmartTurn", withExtension: "mlmodelc") { return url }
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/SmartTurn.mlmodelc")
        return FileManager.default.fileExists(atPath: source.path) ? source : nil
    }

    init() {
        let config = MLModelConfiguration()
        config.computeUnits = .cpuAndNeuralEngine
        model = Self.resource.flatMap { try? MLModel(contentsOf: $0, configuration: config) }
        if model == nil { Log.note("smart turn: no model") }
    }

    var available: Bool { model != nil }

    func warm() {
        let started = Date()
        _ = probability([Float](repeating: 0, count: Self.rate))
        Log.note("smart turn: ready in \(Int(Date().timeIntervalSince(started) * 1000)) ms")
    }

    /// How likely the speaker has finished, from 16 kHz mono samples in [-1, 1] ending now (the
    /// pause included). Like Pipecat: the last 8 s, silence-padded at the start when shorter.
    func probability(_ samples: [Float]) -> Double? {
        guard let model, !samples.isEmpty,
              let input = try? MLMultiArray(shape: [1, NSNumber(value: Self.window)], dataType: .float32) else { return nil }
        let pointer = input.dataPointer.bindMemory(to: Float.self, capacity: Self.window)
        pointer.initialize(repeating: 0, count: Self.window)
        let tail = samples.suffix(Self.window)
        tail.withContiguousStorageIfAvailable { buffer in
            (pointer + (Self.window - buffer.count)).update(from: buffer.baseAddress!, count: buffer.count)
        } ?? Array(tail).withUnsafeBufferPointer { buffer in
            (pointer + (Self.window - buffer.count)).update(from: buffer.baseAddress!, count: buffer.count)
        }
        let output: MLFeatureProvider? = lock.withLock {
            try? model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["audio": MLFeatureValue(multiArray: input)]))
        }
        guard let value = output?.featureValue(for: "finished")?.multiArrayValue, value.count > 0 else { return nil }
        return value[0].doubleValue
    }
}
