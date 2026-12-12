import AVFoundation
import Foundation

/// `Vesper --barge-eval ref.wav mic.wav [ref.wav mic.wav …] [--offset ms]`: the barge-in detector
/// on recordings, with no mic and no speaker. ref.wav is what Vesper played (24 kHz mono), mic.wav
/// what the mic heard over the same span (16 kHz mono). Pairs run in order as one reply after
/// another, so what was learned about the room carries over. `--offset` is how far the mic's clock
/// runs behind the player's. Prints each pause with its time, then what it learned.
enum BargeEval {
    static func run(_ arguments: [String]) -> Bool {
        var files = Array(arguments.drop { $0 != "--barge-eval" }.dropFirst())
        var offset = 0.0
        if let at = files.firstIndex(of: "--offset"), at + 1 < files.count {
            offset = (Double(files[at + 1]) ?? 0) / 1000
            files.removeSubrange(at...(at + 1))
        }
        let tracing = files.contains("--trace")
        files.removeAll { $0 == "--trace" }
        guard files.count >= 2, files.count.isMultiple(of: 2) else { return false }
        TalkDetector.tune(ProcessInfo.processInfo.environment)
        var detector = TalkDetector()
        if tracing {
            detector.trace = { time, mic, echo, floor, voice in
                let sum = { (x: [Float]) in 10 * log10(Double(x[TalkDetector.voiced].reduce(0, +)) + 1e-12) }
                print(String(format: "T %.2f mic %.1f echo %.1f floor %.1f %@", time, sum(mic), sum(echo), sum(floor), voice ? "VOICE" : ""))
            }
        }
        for pair in stride(from: 0, to: files.count, by: 2) {
            guard let played = load(files[pair], rate: 24_000), let heard = load(files[pair + 1], rate: 16_000) else {
                print("bad file in \(files[pair]) / \(files[pair + 1])")
                return false
            }
            let pauses = Self.pauses(played: played, heard: heard, offset: offset, detector: &detector)
                .map { String(format: "%.2f/%.2f", $0.onset, $0.time) }
            let lag = detector.calibration.lag.map { "\($0 * 10) ms" } ?? "unknown"
            print(String(format: "%@  pauses: [%@]  echo %.0f dB  delay %@%@", (files[pair + 1] as NSString).lastPathComponent,
                         pauses.joined(separator: ", "), detector.echoLevel, lag, detector.strict ? "  strict" : ""))
        }
        return true
    }

    /// One reply: `played` at 24 kHz from time 0, `heard` at 16 kHz over the same span. After a
    /// pause it listens again a second later, as after a resume.
    static func pauses(played: [Float], heard: [Float], offset: Double = 0, detector: inout TalkDetector,
                       speech: (Double) -> Bool = { _ in true }) -> [(onset: Double, time: Double)] {
        detector.start(volume: nil)
        let reference = BandAnalyzer(rate: 24_000)
        var index = 0
        played.withUnsafeBufferPointer { reference.push($0) { bands, _ in detector.play(bands, at: index); index += 1 } }
        detector.anchor(position: 0, host: 0)
        let mic = BandAnalyzer(rate: 16_000)
        var found: [(onset: Double, time: Double)] = []
        var start = 0
        while start < heard.count {
            let end = min(heard.count, start + 160)
            heard[start..<end].withUnsafeBufferPointer { chunk in
                mic.push(chunk) { bands, taken in
                    let time = Double(start + taken) / 16_000 - 0.016 - offset
                    guard let onset = detector.hear(bands, at: time, speech: speech(time)) else { return }
                    found.append((onset, time))
                    detector.hold()
                    detector.anchor(position: (time + 1) * 24_000, host: time + 1)
                }
            }
            start = end
        }
        detector.end()
        return found
    }

    private static func load(_ path: String, rate: Double) -> [Float]? {
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path), commonFormat: .pcmFormatFloat32, interleaved: false),
              file.fileFormat.sampleRate == rate, file.fileFormat.channelCount == 1,
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: buffer)) != nil, let samples = buffer.floatChannelData?[0] else { return nil }
        return Array(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
    }
}
