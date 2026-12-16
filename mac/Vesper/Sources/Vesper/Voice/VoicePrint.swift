import Accelerate
import CoreML
import Foundation

/// Whose voice is this? WeSpeaker's ResNet34 (Resources/SpeakerEmbedding.mlmodelc, CC BY 4.0, see
/// speaker.NOTICE.txt) turns a stretch of speech into 256 numbers; two stretches of the same
/// person point the same way (cosine 0.6-0.8), different people don't (around 0.1). Vesper keeps
/// only the user's average (`VoicePrint`), never the audio.
final class SpeakerModel: @unchecked Sendable {
    static let shared = SpeakerModel()
    /// Under 1 s of speech says too little about who is talking.
    static let shortest = 16_000

    private let model: MLModel?
    private let lock = NSLock()

    /// The compiled model in the app bundle, or in the source tree for a debug build run from `.build`.
    static var resource: URL? {
        if let url = Bundle.main.url(forResource: "SpeakerEmbedding", withExtension: "mlmodelc") { return url }
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Resources/SpeakerEmbedding.mlmodelc")
        return FileManager.default.fileExists(atPath: source.path) ? source : nil
    }

    init() {
        let config = MLModelConfiguration()
        config.computeUnits = .all
        model = Self.resource.flatMap { try? MLModel(contentsOf: $0, configuration: config) }
        if model == nil { Log.note("voice print: no speaker model") }
    }

    var available: Bool { model != nil }

    /// The unit-length voice embedding of 16 kHz mono samples in [-1, 1], or nil when too short.
    func embedding(_ samples: [Float]) -> [Float]? {
        guard let model, samples.count >= Self.shortest else { return nil }
        let feats = Fbank.compute(samples)
        let frames = feats.count / Fbank.bins
        guard frames >= 50, let input = try? MLMultiArray(shape: [1, NSNumber(value: frames), NSNumber(value: Fbank.bins)], dataType: .float32) else { return nil }
        let pointer = input.dataPointer.bindMemory(to: Float.self, capacity: feats.count)
        feats.withUnsafeBufferPointer { pointer.update(from: $0.baseAddress!, count: feats.count) }
        let output: MLFeatureProvider? = lock.withLock {
            try? model.prediction(from: MLDictionaryFeatureProvider(dictionary: ["feats": MLFeatureValue(multiArray: input)]))
        }
        guard let array = output?.featureValue(for: "embedding")?.multiArrayValue, array.count == 256 else { return nil }
        var vector = (0..<256).map { array[$0].floatValue }
        let norm = sqrt(vector.reduce(0) { $0 + $1 * $1 })
        guard norm > 0 else { return nil }
        vDSP.divide(vector, norm, result: &vector)
        return vector
    }

    static func similarity(_ a: [Float], _ b: [Float]) -> Float {
        guard a.count == b.count, !a.isEmpty else { return 0 }
        return vDSP.dot(a, b)
    }
}

/// Kaldi's 80-bin log mel filterbank as WeSpeaker computes it (torchaudio.compliance.kaldi.fbank:
/// 25 ms Hamming frames every 10 ms, DC removed, pre-emphasis 0.97, 512-point power spectrum, mel
/// bins from 20 Hz to 8 kHz, on samples scaled to 16-bit), then each bin minus its mean over time.
/// Row-major, `bins` values per frame.
enum Fbank {
    static let bins = 80
    private static let length = 400, shift = 160, size = 512

    private static let window: [Float] = (0..<length).map { 0.54 - 0.46 * cos(2 * Float.pi * Float($0) / Float(length - 1)) }

    /// `weights[bin]`: (first FFT bin, weights) of each triangular mel filter.
    private static let filters: [(Int, [Float])] = {
        func mel(_ hz: Double) -> Double { 1127 * log(1 + hz / 700) }
        let low = mel(20), high = mel(8000)
        let delta = (high - low) / Double(bins + 1)
        return (0..<bins).map { bin in
            let left = low + Double(bin) * delta, center = left + delta, right = center + delta
            var first = -1
            var weights: [Float] = []
            for index in 0..<(size / 2) {
                let m = mel(Double(index) * 16_000 / Double(size))
                guard m > left, m < right else {
                    if first >= 0 { break } else { continue }
                }
                if first < 0 { first = index }
                weights.append(Float(m <= center ? (m - left) / (center - left) : (right - m) / (right - center)))
            }
            return (max(first, 0), weights)
        }
    }()

    static func compute(_ samples: [Float]) -> [Float] {
        guard samples.count >= length,
              let dft = try? vDSP.DiscreteFourierTransform(previous: nil, count: size, direction: .forward,
                                                      transformType: .complexReal, ofType: Float.self) else { return [] }
        let frames = 1 + (samples.count - length) / shift
        var out = [Float](repeating: 0, count: frames * bins)
        var frame = [Float](repeating: 0, count: size)
        var power = [Float](repeating: 0, count: size / 2)
        for index in 0..<frames {
            let start = index * shift
            for i in 0..<length { frame[i] = samples[start + i] * 32768 }
            let mean = vDSP.mean(frame[0..<length])
            for i in 0..<length { frame[i] -= mean }
            for i in stride(from: length - 1, through: 1, by: -1) { frame[i] -= 0.97 * frame[i - 1] }
            frame[0] -= 0.97 * frame[0]
            for i in 0..<length { frame[i] *= window[i] }
            for i in length..<size { frame[i] = 0 }
            // Real input as interleaved pairs (even, odd); the output packs DC in real[0] and
            // Nyquist in imag[0], both scaled by 2.
            let evens = stride(from: 0, to: size, by: 2).map { frame[$0] }
            let odds = stride(from: 1, to: size, by: 2).map { frame[$0] }
            var real = [Float](repeating: 0, count: size / 2), imag = real
            dft.transform(inputReal: evens, inputImaginary: odds, outputReal: &real, outputImaginary: &imag)
            power[0] = real[0] * real[0] / 4
            for i in 1..<(size / 2) { power[i] = (real[i] * real[i] + imag[i] * imag[i]) / 4 }
            for (bin, filter) in filters.enumerated() {
                var energy: Float = 0
                for (offset, weight) in filter.1.enumerated() { energy += weight * power[filter.0 + offset] }
                out[index * bins + bin] = log(max(energy, Float.ulpOfOne))
            }
        }
        // Cepstral mean normalization: each bin minus its mean over the utterance.
        for bin in 0..<bins {
            var sum: Float = 0
            for index in 0..<frames { sum += out[index * bins + bin] }
            let mean = sum / Float(frames)
            for index in 0..<frames { out[index * bins + bin] -= mean }
        }
        return out
    }
}

/// The user's voice, learned from what is surely theirs (push-to-talk, a sentence with the name).
/// An average of their recent embeddings, kept in UserDefaults; no audio is ever kept.
struct VoicePrint: Sendable {
    private(set) var vector: [Float]
    private(set) var samples: Int

    static let key = "userVoicePrint"
    /// Turns it takes before the print is trusted.
    static let ready = 3

    init(vector: [Float] = [], samples: Int = 0) {
        self.vector = vector
        self.samples = samples
    }

    static func load() -> VoicePrint {
        let defaults = UserDefaults.standard
        guard let stored = defaults.array(forKey: key) as? [Double], stored.count == 256 else { return VoicePrint() }
        return VoicePrint(vector: stored.map(Float.init), samples: defaults.integer(forKey: key + "Count"))
    }

    func save() {
        UserDefaults.standard.set(vector.map(Double.init), forKey: Self.key)
        UserDefaults.standard.set(samples, forKey: Self.key + "Count")
    }

    var trusted: Bool { samples >= Self.ready }

    /// A running average that settles after ~10 turns and keeps following slow changes.
    mutating func learn(_ embedding: [Float]) {
        guard embedding.count == 256 else { return }
        if vector.isEmpty {
            vector = embedding
        } else {
            let rate: Float = samples < 10 ? 1 / Float(samples + 1) : 0.1
            vector = zip(vector, embedding).map { $0 * (1 - rate) + $1 * rate }
        }
        let norm = sqrt(vector.reduce(0) { $0 + $1 * $1 })
        if norm > 0 { vector = vector.map { $0 / norm } }
        samples += 1
    }

    func score(_ embedding: [Float]) -> Float? {
        trusted ? SpeakerModel.similarity(vector, embedding) : nil
    }
}

/// `Vesper --speaker-test a.wav b.wav ...`: embeddings and their similarities, to check the Swift
/// features and model against the Python reference (scripts/speaker_convert.py).
enum SpeakerCheck {
    static func run(_ arguments: [String]) -> Bool {
        guard let index = arguments.firstIndex(of: "--speaker-test") else { return false }
        let paths = Array(arguments[(index + 1)...])
        var embeddings: [(String, [Float])] = []
        for path in paths {
            guard let samples = try? EchoTest.wav16k(URL(fileURLWithPath: path)) else { print("cannot read \(path)"); return false }
            let feats = Fbank.compute(samples)
            let started = Date()
            guard let embedding = SpeakerModel.shared.embedding(samples) else { print("no embedding for \(path)"); return false }
            let name = URL(fileURLWithPath: path).lastPathComponent
            print(name, "frames", feats.count / Fbank.bins, "feat[50][40]", String(format: "%.4f", feats.count > 50 * 80 + 40 ? feats[50 * 80 + 40] : 0),
                  "emb[:4]", embedding.prefix(4).map { String(format: "%.4f", $0) }, String(format: "%.0f ms", Date().timeIntervalSince(started) * 1000))
            embeddings.append((name, embedding))
        }
        for i in embeddings.indices {
            for j in embeddings.indices where j > i {
                print("cos", embeddings[i].0, embeddings[j].0, String(format: "%.3f", SpeakerModel.similarity(embeddings[i].1, embeddings[j].1)))
            }
        }
        return true
    }
}

/// `defaults write in.vesper.mac voiceLock shadow|on|off`. "shadow" (the default for now) scores
/// every request against the user's voice and writes the score to heard.txt, dropping nothing;
/// "on" ignores unnamed requests in another voice.
enum VoiceLock {
    enum Mode: String { case off, shadow, on }

    static var mode: Mode { Mode(rawValue: UserDefaults.standard.string(forKey: "voiceLock") ?? "") ?? .shadow }
    /// Below this, not the user (provisional: set from the shadow scores).
    static let threshold: Float = 0.45
    /// This close, surely the user: it keeps the print following their voice.
    static let sure: Float = 0.6
    /// A turn that should be theirs (the name, ⌥⌥) still doesn't teach below this.
    static let teachFloor: Float = 0.3
    /// Words over her reply, or starting right after it, below this are her own voice back from the
    /// speakers, in every lock mode. Measured 2026-12-18: her echo −0.01 to 0.06, the user talking
    /// over her 0.38 to 0.74.
    static let echoFloor: Float = 0.25
}
