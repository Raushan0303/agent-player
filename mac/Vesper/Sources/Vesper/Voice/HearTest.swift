import AppKit
import AVFoundation

/// `open -n Vesper.app --args --hear clip.wav out.txt`: plays a 16 kHz mono clip into the
/// on-device wake listener at real-time pace, the way the microphone would, and writes
/// each partial result with when it arrived and what the instant layer would do with it.
@MainActor
enum HearTest {
    static func run(_ clip: String, writingTo path: String) async -> Bool {
        var lines: [String] = []
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: clip), commonFormat: .pcmFormatInt16, interleaved: false),
              file.fileFormat.sampleRate == 16_000,
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: buffer)) != nil, let samples = buffer.int16ChannelData?[0] else {
            try? "bad clip (needs 16 kHz mono WAV)\n".write(toFile: path, atomically: true, encoding: .utf8)
            return false
        }
        let pcm = Data(bytes: samples, count: Int(buffer.frameLength) * 2)
        let apps = Set(MacTools.installedApps().keys).union(MacTools.aliases.keys)
        let listener = WakeListener()
        let begin = ProcessInfo.processInfo.systemUptime
        func stamp() -> String { String(format: "%5.2fs", ProcessInfo.processInfo.systemUptime - begin) }
        listener.start { result in
            guard let result else { lines.append("\(stamp())  (ended)"); return }
            let wake = WakeWord.matches(result.text)
            let action = Instant.read(Instant.fromMac(VoiceInput.afterName(result.text), apps: apps), projects: [], apps: apps)?.action
            lines.append("\(stamp())  \(result.final ? "final" : "part ")  wake=\(wake)  instant=\(action.map { "\($0)" } ?? "-")  \(result.text)")
        }
        // Quiet first, as in the app, where the listener has been running for minutes.
        let warm = ProcessInfo.processInfo.systemUptime
        let quiet = Data(count: 1024)
        for index in 0..<190 {
            listener.append(AudioFrame(data: quiet, time: warm + Double(index * 1024) / 32_000, rms: 0))
            try? await Task.sleep(for: .milliseconds(32))
        }
        let started = warm + 190 * 1024 / 32_000
        lines.append("\(stamp())  audio starts (\(String(format: "%.2f", Double(pcm.count) / 32_000)) s)")
        var offset = 0
        while offset < pcm.count {
            let chunk = pcm.subdata(in: offset..<min(pcm.count, offset + 1024))
            listener.append(AudioFrame(data: chunk, time: started + Double(offset) / 32_000, rms: 0.05))
            offset += chunk.count
            try? await Task.sleep(for: .milliseconds(32))
        }
        lines.append("\(stamp())  audio ends")
        // Room noise, not digital zeros, after the words.
        let silence = Data((0..<512).flatMap { _ -> [UInt8] in
            let sample = Int16.random(in: -40...40)
            return [UInt8(truncatingIfNeeded: sample), UInt8(truncatingIfNeeded: sample >> 8)]
        })
        for index in 0..<160 {
            listener.append(AudioFrame(data: silence, time: started + Double(pcm.count + index * 1024) / 32_000, rms: 0))
            try? await Task.sleep(for: .milliseconds(32))
        }
        listener.stop()
        try? lines.joined(separator: "\n").appending("\n").write(toFile: path, atomically: true, encoding: .utf8)
        return true
    }
}
