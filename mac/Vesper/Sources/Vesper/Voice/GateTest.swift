import AVFoundation
import Foundation

/// `open -n -W Vesper.app --args --gate-test clip.wav out.txt [--wake] [--expect 0,22]`: a muted
/// run. A 16 kHz mono recording goes into VoiceInput at real-time pace in place of the
/// microphone (which never opens; nothing is spoken), and out.txt says which words became
/// requests and which were ignored, and why. Without --wake it is a conversation, with Vesper
/// waiting for an answer at each --expect time (seconds into the clip, default 0); with --wake
/// only the wake word is listened for.
@MainActor
private final class EarlyPlan {
    var ready: String?
    var busy = false
}

@MainActor
enum GateTest {
    /// With `early`, a pause asks the real reflex (Groq, else Claude) for the early plan, as the app
    /// does, so the log shows when a finished plan ends the turn before Deepgram closes it.
    static func run(_ clip: String, writingTo path: String, wake: Bool, expect: [Double], early: Bool = false) async -> Bool {
        Log.mirror(to: path)
        guard let pcm = load(clip) else {
            Log.note("gate-test: bad clip (needs 16 kHz mono WAV)")
            return false
        }
        VoiceInput.testAudio = true
        let input = VoiceInput()
        input.onTranscript = { Log.note("gate-test: \($0.final ? "REQUEST" : "words  ")\($0.named ? " (named)" : "") \($0.text)") }
        input.onSummon = { Log.note("gate-test: SUMMON \($0)") }
        input.onError = { Log.note("gate-test: error \($0)") }
        input.onNotice = { Log.note("gate-test: notice \($0)") }
        if early, let agent = ComputerAgent.Configuration() {
            let plan = EarlyPlan()
            input.planReady = { words in plan.ready.map { Reflex.sameWords($0, words) } ?? false }
            input.onPause = { words in
                guard !plan.busy, !(plan.ready.map { Reflex.sameWords($0, words) } ?? false) else { return }
                plan.busy = true
                let asked = Date()
                Log.note("gate-test: pause, early plan asked")
                Task { @MainActor in
                    let reply = try? await Reflex.early.ask(Reflex.request(words, opened: nil, speaking: true),
                                                            path: agent.claude, model: agent.model)
                    plan.busy = false
                    let outcome = reply.flatMap(Reflex.decode)
                    let ms = Int(Date().timeIntervalSince(asked) * 1000)
                    Log.note("gate-test: early plan in \(ms) ms: \(outcome.map { "\($0)" } ?? "none")")
                    if let outcome, outcome != .wait, outcome != .act([], say: "") { plan.ready = words }
                }
            }
        }
        func clock() -> TimeInterval { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }
        if wake { input.monitor(wake: true) }
        else { input.listen(.manual, credential: VoiceCredentials().deepgram, projects: [], continuous: true) }

        // A quiet room first, as in the app, while the listener or the socket gets ready.
        let room = noise(seconds: 2)
        var waits = expect.sorted()
        let start = clock()
        let audio = room + pcm
        let lead = Double(room.count) / 32_000
        var offset = 0
        while offset < audio.count {
            let elapsed = Double(offset) / 32_000 - lead
            while let next = waits.first, next <= elapsed {
                waits.removeFirst()
                input.expect()
                Log.note(String(format: "gate-test: Vesper waits for an answer (%.1f s into the clip)", next))
            }
            // Three 10 ms frames at a time, stamped like the microphone's.
            for _ in 0..<3 where offset < audio.count {
                let chunk = audio.subdata(in: offset..<min(audio.count, offset + 320))
                input.inject(AudioFrame(data: chunk, time: start + Double(offset) / 32_000, rms: rms(chunk)))
                offset += chunk.count
            }
            let wait = start + Double(offset) / 32_000 - clock()
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
        }
        Log.note("gate-test: clip ends")
        // Room noise after the words, so the last sentence can close.
        let tail = noise(seconds: 4)
        var at = 0
        while at < tail.count {
            let chunk = tail.subdata(in: at..<min(tail.count, at + 320))
            input.inject(AudioFrame(data: chunk, time: start + Double(audio.count + at) / 32_000, rms: rms(chunk)))
            at += chunk.count
            if at % 960 == 0 { try? await Task.sleep(for: .milliseconds(30)) }
        }
        input.stop()
        input.closeSpare()
        Log.note("gate-test: done")
        return true
    }

    private static func load(_ clip: String) -> Data? {
        guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: clip), commonFormat: .pcmFormatInt16, interleaved: false),
              file.fileFormat.sampleRate == 16_000, file.fileFormat.channelCount == 1,
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: buffer)) != nil, let samples = buffer.int16ChannelData?[0] else { return nil }
        return Data(bytes: samples, count: Int(buffer.frameLength) * 2)
    }

    /// A fan-like hiss at about -52 dBFS.
    private static func noise(seconds: Double) -> Data {
        let count = Int(seconds * 16_000)
        var data = Data(capacity: count * 2)
        for _ in 0..<count {
            let sample = Int16.random(in: -140...140)
            withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
        }
        return data
    }

    private static func rms(_ data: Data) -> Float {
        let count = data.count / 2
        guard count > 0 else { return 0 }
        var energy: Float = 0
        data.withUnsafeBytes { raw in
            for index in 0..<count {
                let value = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32768
                energy += value * value
            }
        }
        return (energy / Float(count)).squareRoot()
    }
}
