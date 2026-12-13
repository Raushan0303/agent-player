import AVFoundation
import Foundation

/// `Vesper --aec-test clip.wav out.txt`: how much of Vesper's own voice the mic hears, with and
/// without Apple's echo cancellation (Voice Processing, as in FaceTime and WebRTC). The clip plays
/// through the speakers twice while the mic is measured; only levels are written, no audio or words.
@MainActor
enum EchoTest {
    private final class Meter: @unchecked Sendable {
        private let lock = NSLock()
        private var sum: Double = 0
        private var count = 0
        private var peak: Float = 0

        func add(_ buffer: AVAudioPCMBuffer) {
            guard let samples = buffer.floatChannelData?[0] else { return }
            var energy: Double = 0, high: Float = 0
            for index in 0..<Int(buffer.frameLength) {
                energy += Double(samples[index] * samples[index])
                high = max(high, abs(samples[index]))
            }
            lock.withLock {
                sum += energy
                count += Int(buffer.frameLength)
                peak = max(peak, high)
            }
        }

        /// RMS in dBFS since the last call, and starts over.
        func take() -> Double {
            lock.withLock {
                defer { sum = 0; count = 0; peak = 0 }
                return 10 * log10(max(sum / Double(max(count, 1)), 1e-12))
            }
        }
    }

    /// The tap runs on the audio thread, never the main actor.
    private nonisolated static func tap(_ meter: Meter) -> AVAudioNodeTapBlock {
        { buffer, _ in meter.add(buffer) }
    }

    static func run(_ arguments: [String]) async -> Bool {
        guard let index = arguments.firstIndex(of: "--aec-test"), index + 2 < arguments.count else { return false }
        let clip = URL(fileURLWithPath: arguments[index + 1])
        var report: [String] = []
        for (variant, processing) in [(1, true), (2, true), (3, true), (0, false)] {
            do {
                let engine = AVAudioEngine()
                // 1: input and output nodes both made first, then voice processing on both.
                // 2: on the output node only. 3: on the input node, with the output made first.
                let made = (engine.inputNode, engine.outputNode)
                if variant == 1 { try made.0.setVoiceProcessingEnabled(true); try made.1.setVoiceProcessingEnabled(true) }
                if variant == 2 { try made.1.setVoiceProcessingEnabled(true) }
                if variant == 3 { try made.0.setVoiceProcessingEnabled(true) }
                let file = try AVAudioFile(forReading: clip)
                let player = AVAudioPlayerNode()
                engine.attach(player)
                engine.connect(player, to: engine.mainMixerNode, format: file.processingFormat)
                let meter = Meter()
                let input = engine.inputNode
                input.installTap(onBus: 0, bufferSize: 1024, format: input.outputFormat(forBus: 0), block: tap(meter))
                try engine.start()
                try await Task.sleep(for: .seconds(1.5)) // settle
                _ = meter.take()
                try await Task.sleep(for: .seconds(1.5))
                let room = meter.take()
                player.scheduleFile(file, at: nil, completionHandler: nil)
                player.play()
                let seconds = Double(file.length) / file.processingFormat.sampleRate
                try await Task.sleep(for: .seconds(seconds))
                let echo = meter.take()
                player.stop()
                input.removeTap(onBus: 0)
                engine.stop()
                report.append(String(format: "%@: room %.1f dBFS, while Vesper plays %.1f dBFS (echo %.1f dB above the room), mic format %@",
                                     processing ? "WITH echo cancellation (variant \(variant))" : "without echo cancellation",
                                     room, echo, echo - room, input.outputFormat(forBus: 0).description))
            } catch {
                report.append("variant \(variant): failed: \(error)")
            }
            try? await Task.sleep(for: .seconds(1))
        }
        try? report.joined(separator: "\n").write(toFile: arguments[index + 2], atomically: true, encoding: .utf8)
        return true
    }
}
