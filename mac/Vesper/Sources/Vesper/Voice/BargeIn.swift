import Accelerate
import AVFoundation
import CoreAudio
import Foundation

/// Band powers of 10 ms hops over a 32 ms window. The mic (16 kHz) and Vesper's own voice
/// (24 kHz) are cut into the same bands, so one can be held against the other.
final class BandAnalyzer {
    /// Band edges in Hz, narrow where two voices differ most.
    static let edges: [Double] = [100, 200, 300, 400, 510, 630, 770, 920, 1080, 1270, 1480, 1720,
                                  2000, 2320, 2700, 3150, 3700, 4400, 5300, 6400, 7600]
    static let count = edges.count - 1
    let hop: Int
    private let length: Int
    private let size: Int
    private let log2n: vDSP_Length
    private let setup: FFTSetup
    private let window: [Float]
    private let scale: Float
    private let bins: [Range<Int>]
    private var history: [Float]
    private var filled = 0
    private var input: [Float]
    private var real: [Float]
    private var imag: [Float]

    init(rate: Double) {
        hop = Int(rate / 100)
        length = Int(rate * 0.032)
        var size = 1, log2n: vDSP_Length = 0
        while size < length { size <<= 1; log2n += 1 }
        self.size = size
        self.log2n = log2n
        setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
        window = vDSP.window(ofType: Float.self, usingSequence: .hanningDenormalized, count: length, isHalfWindow: false)
        // vDSP's real FFT returns twice the DFT. This makes a band's value the mean square of the
        // signal in that band, so a sine of amplitude A reads A²/2 in its band.
        scale = 1 / (2 * Float(size) * vDSP.sumOfSquares(window))
        let resolution = rate / Double(size)
        bins = (0..<Self.count).map { band in
            let low = max(1, Int((Self.edges[band] / resolution).rounded()))
            let high = min(size / 2, max(low + 1, Int((Self.edges[band + 1] / resolution).rounded())))
            return low..<high
        }
        history = [Float](repeating: 0, count: length)
        input = [Float](repeating: 0, count: size)
        real = [Float](repeating: 0, count: size / 2)
        imag = [Float](repeating: 0, count: size / 2)
    }

    deinit { vDSP_destroy_fftsetup(setup) }

    func reset() {
        history = [Float](repeating: 0, count: length)
        filled = 0
    }

    /// Calls `frame` for every hop completed by `samples`, with the band powers and how many
    /// of `samples` had been taken when that hop ended.
    func push(_ samples: UnsafeBufferPointer<Float>, frame: ([Float], Int) -> Void) {
        var offset = 0
        while offset < samples.count {
            let take = min(hop - filled, samples.count - offset)
            history.removeFirst(take)
            history.append(contentsOf: samples[offset..<offset + take])
            filled += take
            offset += take
            if filled == hop {
                filled = 0
                frame(analyze(), offset)
            }
        }
    }

    private func analyze() -> [Float] {
        vDSP_vmul(history, 1, window, 1, &input, 1, vDSP_Length(length))
        var bands = [Float](repeating: 0, count: Self.count)
        let half = size / 2
        real.withUnsafeMutableBufferPointer { re in
            imag.withUnsafeMutableBufferPointer { im in
                var split = DSPSplitComplex(realp: re.baseAddress!, imagp: im.baseAddress!)
                input.withUnsafeBufferPointer { samples in
                    samples.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: half) {
                        vDSP_ctoz($0, 2, &split, 1, vDSP_Length(half))
                    }
                }
                vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(kFFTDirection_Forward))
                for band in 0..<Self.count {
                    var sum: Float = 0
                    for k in bins[band] { sum += re[k] * re[k] + im[k] * im[k] }
                    bands[band] = sum * scale
                }
            }
        }
        return bands
    }
}

/// Decides whether the user is talking over Vesper. The laptop speakers reach the mic, so
/// loudness can't tell them apart (that is why only stop words used to work). Vesper knows
/// exactly what it is playing, so it learns how loudly each band of its own voice comes back
/// through the room and counts only sound that this echo and the room's noise can't explain.
/// With earbuds the echo is nothing and this is a plain voice detector; on the speakers it hears
/// the user in Vesper's gaps and in the bands where Vesper is quiet.
struct TalkDetector {
    struct Calibration: Codable, Equatable {
        /// ln(mic power ÷ played power) per band, against the echo of every likely delay. It
        /// starts 6.5 dB high: deaf for the first second on a new speaker rather than jumpy.
        var wide = [Float](repeating: 1.5, count: BandAnalyzer.count)
        /// The same against the echo at the learned delay only.
        var near = [Float](repeating: 1.5, count: BandAnalyzer.count)
        var nearLearned = false
        /// How many 10 ms frames after the playback clock the mic hears Vesper.
        var lag: Int?
        /// Output volume (dB) the gains were learned at.
        var volume: Float?
        /// Extra care after a pause for nothing, fading as Vesper talks on.
        var caution = [Float](repeating: 0, count: BandAnalyzer.count)
    }

    struct Frame { let mic: [Float]; let echo: [Float]; let floor: [Float]; let gains: [Float] }

    private struct Correlation {
        var n: Float = 0, x: Float = 0, y: Float = 0, xx: Float = 0, yy: Float = 0, xy: Float = 0
        mutating func add(_ a: Float, _ b: Float) {
            let keep: Float = 0.997
            n = n * keep + 1; x = x * keep + a; y = y * keep + b
            xx = xx * keep + a * a; yy = yy * keep + b * b; xy = xy * keep + a * b
        }
        var value: Float {
            guard n > 1 else { return 0 }
            let mx = x / n, my = y / n
            let vx = xx / n - mx * mx, vy = yy / n - my * my
            return vx > 1e-4 && vy > 1e-4 ? (xy / n - mx * my) / (vx * vy).squareRoot() : 0
        }
    }

    static let lags = -10...30
    /// Pipecat starts a user turn after 0.2 s of voice. Here: 120 ms of the last 300 (simulated
    /// rooms, 972 talk-overs: 96% caught, half within 0.29 s; 1 false pause in 1,080 replies).
    static let window = 30
    nonisolated(unsafe) static var needed = 12
    static let speech = 0..<17 // 100 Hz – 4.4 kHz
    static let voiced = 0..<12 // 100 Hz – 2 kHz
    /// What laptop speakers actually play (300 Hz – 4.4 kHz): the delay is found here.
    static let passed = 2..<17
    /// The room's echo dies away about 1.2 dB every 10 ms.
    static let decay: Float = 0.76
    /// The user must be 4 dB over the predicted echo plus the room's noise…
    nonisolated(unsafe) static var margin: Float = 2.5
    /// …in at least three bands, and that unexplained voice must reach -45 dBFS.
    nonisolated(unsafe) static var bands = 3
    static let level: Float = 3e-5
    static let rate = 24_000.0

    var calibration = Calibration()
    /// `--barge-eval --trace`: every judged frame (time, mic, predicted echo, floor, voice).
    var trace: ((Double, [Float], [Float], [Float], Bool) -> Void)?
    private var echo: [[Float]] = []
    private var played: [Float] = []
    private var peak = [Float](repeating: 0, count: BandAnalyzer.count)
    private var playing = false
    private var anchor: (position: Double, host: Double)?
    private var armedAfter = 0.0
    private var floor = [Float](repeating: 1, count: BandAnalyzer.count)
    private var flags: [(voice: Bool, time: Double)] = []
    private(set) var lastVoice = -Double.infinity
    private var room: [Bool] = []
    private(set) var strict = false
    private var wideRatios = [[Float]](repeating: [], count: BandAnalyzer.count)
    private var nearRatios = [[Float]](repeating: [], count: BandAnalyzer.count)
    private var judged = 0
    private var correlations = [Correlation](repeating: Correlation(), count: lags.count)
    private var correlated = 0
    private(set) var recent: [Frame] = []

    /// A new reply. `volume` is the output volume now; gains learned at another volume move with it.
    mutating func start(volume: Float?) {
        if let volume, let before = calibration.volume {
            let shift = (volume - before) * Float(M_LN10) / 10
            calibration.wide = calibration.wide.map { $0 + shift }
            calibration.near = calibration.near.map { $0 + shift }
        }
        if volume != nil { calibration.volume = volume }
        echo = []
        played = []
        peak = [Float](repeating: 0, count: BandAnalyzer.count)
        playing = false
        anchor = nil
        flags = []
        recent = []
        wideRatios = [[Float]](repeating: [], count: BandAnalyzer.count)
        nearRatios = [[Float]](repeating: [], count: BandAnalyzer.count)
        // Speech or music in the room just before Vesper spoke (a video, a call): be harder to convince.
        strict = room.count >= 150 && room.filter { $0 }.count * 2 >= room.count
    }

    /// Reference frame `index` covers Vesper's samples up to (index + 1) × 240.
    mutating func play(_ bands: [Float], at index: Int) {
        guard index >= 0 else { return }
        let silent = [Float](repeating: 0, count: BandAnalyzer.count)
        while echo.count < index {
            echo.append((echo.last ?? silent).map { $0 * Self.decay })
            played.append(0)
        }
        let previous = index > 0 ? echo[index - 1] : silent
        var smoothed = bands
        for band in smoothed.indices {
            smoothed[band] = max(bands[band], previous[band] * Self.decay)
            peak[band] = max(peak[band], bands[band])
        }
        let total = bands[Self.passed].reduce(0, +)
        if index < echo.count {
            echo[index] = smoothed
            played[index] = total
        } else {
            echo.append(smoothed)
            played.append(total)
        }
    }

    /// Where the playback clock is: reference sample `position` reaches the speaker at `host`.
    mutating func anchor(position: Double, host: Double) {
        if !playing {
            playing = true
            armedAfter = host + 0.1
            flags = []
        }
        anchor = (position, host)
    }

    mutating func hold() {
        playing = false
        anchor = nil
        flags = []
    }

    mutating func end() { hold() }

    /// One 10 ms frame of the mic, centred at `time`. Returns when the user's voice began, once
    /// it has been heard long enough and `speech` agrees it is a voice (Silero: a cough, a click
    /// or music in Vesper's gaps is sound the echo can't explain, but not speech).
    mutating func hear(_ mic: [Float], at time: Double, speech: @autoclosure () -> Bool = true) -> Double? {
        for band in floor.indices { floor[band] = min(mic[band], floor[band] * 1.005) }
        guard playing, let anchor, time >= armedAfter else {
            if !playing {
                room.append(plainVoice(mic))
                if room.count > 300 { room.removeFirst() }
            }
            return nil
        }
        let position = anchor.position + (time - anchor.host) * Self.rate
        let center = Int(((position + 144) / 240).rounded())
        let wide = expected(center: center, lags: Self.lags)
        let narrow = calibration.lag.map { expected(center: center, lags: ($0 - 2)...($0 + 2)) }
        learn(mic, wide: wide, narrow: narrow, center: center)
        let useNear = narrow != nil && calibration.nearLearned
        let basis = useNear ? narrow! : wide
        let used = useNear ? calibration.near : calibration.wide
        var predicted = [Float](repeating: 0, count: BandAnalyzer.count)
        for band in predicted.indices {
            var value = basis[band]
            // Small speakers smear a little of each band into the next.
            if band > 0 { value = max(value, basis[band - 1] * 0.05) }
            if band + 1 < basis.count { value = max(value, basis[band + 1] * 0.05) }
            predicted[band] = exp(used[band] + calibration.caution[band]) * value
        }
        let margin = strict ? 6 : Self.margin
        var excess: Float = 0, voicedExcess: Float = 0, over = 0
        for band in Self.speech {
            let extra = mic[band] - margin * (predicted[band] + floor[band])
            guard extra > 0 else { continue }
            excess += extra
            over += 1
            if Self.voiced.contains(band) { voicedExcess += extra }
        }
        let voice = over >= Self.bands && voicedExcess >= Self.level && voicedExcess >= 0.25 * excess
        trace?(time, mic, predicted, floor, voice)
        if voice { lastVoice = time }
        calibration.caution = calibration.caution.map { $0 * 0.998 }
        recent.append(Frame(mic: mic, echo: basis, floor: floor, gains: used))
        if recent.count > Self.window { recent.removeFirst() }
        flags.append((voice, time))
        if flags.count > Self.window { flags.removeFirst() }
        let count = flags.filter { $0.voice }.count
        let fresh = flags.suffix(6).filter { $0.voice }.count
        guard count >= (strict ? 20 : Self.needed), fresh >= 2, let first = flags.first(where: { $0.voice }), speech() else { return nil }
        playing = false // One alarm per reply until it plays on.
        flags = []
        return first.time - 0.016
    }

    /// The echo to expect at the mic now, per band: the loudest of the candidate delays.
    private func expected(center: Int, lags: ClosedRange<Int>) -> [Float] {
        var result = [Float](repeating: 0, count: BandAnalyzer.count)
        for lag in lags {
            let index = center - lag
            guard echo.indices.contains(index) else { continue }
            for band in result.indices { result[band] = max(result[band], echo[index][band]) }
        }
        return result
    }

    private func plainVoice(_ mic: [Float]) -> Bool {
        var voiced: Float = 0
        for band in Self.voiced { voiced += max(0, mic[band] - Self.margin * floor[band]) }
        return voiced >= Self.level
    }

    /// Every frame teaches it, even one with the user in it: the gains are a high percentile of
    /// the last 4 s, and Vesper alone fills most of those, so a little talk over her barely moves them.
    private mutating func learn(_ mic: [Float], wide: [Float], narrow: [Float]?, center: Int) {
        func add(_ ratios: inout [[Float]], _ reference: [Float]) {
            for band in Self.speech where reference[band] > 1e-10 && reference[band] > peak[band] * 0.003 {
                ratios[band].append(log(max(mic[band] - floor[band], 1e-14) / reference[band]))
                if ratios[band].count > 400 { ratios[band].removeFirst() }
            }
        }
        add(&wideRatios, wide)
        if let narrow { add(&nearRatios, narrow) }
        judged += 1
        if judged % 10 == 0 {
            Self.refresh(&calibration.wide, from: wideRatios)
            if calibration.lag != nil, Self.refresh(&calibration.near, from: nearRatios) { calibration.nearLearned = true }
        }
        // The delay: where the mic's loudness follows Vesper's most closely.
        guard wide[Self.passed].reduce(0, +) > 1e-9 else { return }
        var heard: Float = 0
        for band in Self.passed { heard += max(mic[band] - floor[band], 0) }
        let x = log(heard + 1e-12)
        for (slot, lag) in Self.lags.enumerated() {
            let index = center - lag
            correlations[slot].add(x, log((played.indices.contains(index) ? played[index] : 0) + 1e-12))
        }
        correlated += 1
        guard correlated >= 150, correlated % 25 == 0 else { return }
        let values = correlations.map(\.value)
        guard let best = values.indices.max(by: { values[$0] < values[$1] }) else { return }
        let others = values.enumerated().filter { abs($0.offset - best) > 3 }.map(\.element)
        let typical = others.isEmpty ? 0 : others.reduce(0, +) / Float(others.count)
        guard values[best] >= 0.4, values[best] - typical >= 0.1 else { return }
        let lag = Self.lags.lowerBound + best
        if let known = calibration.lag, abs(known - lag) <= 1 { return }
        calibration.lag = lag
        calibration.nearLearned = false
        nearRatios = [[Float]](repeating: [], count: BandAnalyzer.count)
    }

    nonisolated(unsafe) static var percentile: Float = 0.9

    /// `--barge-eval` tries other settings through the environment.
    static func tune(_ environment: [String: String]) {
        if let value = environment["BARGE_NEEDED"].flatMap(Int.init) { needed = value }
        if let value = environment["BARGE_MARGIN"].flatMap(Float.init) { margin = value }
        if let value = environment["BARGE_BANDS"].flatMap(Int.init) { bands = value }
        if let value = environment["BARGE_PERCENTILE"].flatMap(Float.init) { percentile = value }
    }

    /// A high percentile (90th) of each band's ratios, once there are enough of them.
    @discardableResult
    private static func refresh(_ gains: inout [Float], from ratios: [[Float]]) -> Bool {
        var changed = false
        for band in speech where ratios[band].count >= 80 {
            let sorted = ratios[band].sorted()
            gains[band] = min(3, sorted[Int(Float(sorted.count - 1) * percentile)])
            changed = true
        }
        return changed
    }

    /// The reply was paused for nothing: no words came. Extra care, so the same sound would not
    /// have counted; it fades as Vesper talks on.
    mutating func falseAlarm() {
        let margin = strict ? 6 : Self.margin
        for frame in recent {
            for band in Self.speech where frame.echo[band] > 1e-10 {
                let needed = log(max(frame.mic[band] / margin - frame.floor[band], 1e-14) / frame.echo[band])
                    - frame.gains[band] + 0.1
                calibration.caution[band] = min(3, max(calibration.caution[band], needed))
            }
        }
    }

    /// How loud Vesper comes back through the room, in dB, for the log.
    var echoLevel: Float {
        let gains = calibration.lag != nil && calibration.nearLearned ? calibration.near : calibration.wide
        let voiced = gains[Self.voiced]
        return voiced.reduce(0, +) / Float(voiced.count) * 10 / Float(M_LN10)
    }
}

/// Hears the user over Vesper's voice (barge-in). The mic calls `hear` on its capture queue,
/// the reply's player calls `play`/`anchor` on its own, and the alarm goes to the main actor.
/// What it learned about the room is kept per output device.
final class BargeIn: @unchecked Sendable {
    static let shared = BargeIn()
    /// Host time in seconds, the clock of `AudioFrame.time`.
    static var clock: TimeInterval { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }
    private let lock = NSLock()
    private var detector = TalkDetector()
    private let analyzer = BandAnalyzer(rate: 16_000)
    private var next = 0.0
    private var reply: ObjectIdentifier?
    private var device: String?
    private var alarms = 0
    private var handler: (@MainActor @Sendable (TimeInterval) -> Void)?

    /// Called on the main actor with the time the user's voice began.
    func onTalk(_ handler: @escaping @MainActor @Sendable (TimeInterval) -> Void) {
        lock.withLock { self.handler = handler }
    }

    func began(_ id: ObjectIdentifier) {
        let output = Output.current()
        lock.withLock {
            if output.uid != device {
                device = output.uid
                detector.calibration = Self.load(output.uid) ?? TalkDetector.Calibration()
            }
            reply = id
            alarms = 0
            detector.start(volume: output.volume)
        }
    }

    func play(_ frames: [[Float]], from index: Int, for id: ObjectIdentifier) {
        lock.withLock {
            guard reply == id else { return }
            for (offset, bands) in frames.enumerated() { detector.play(bands, at: index + offset) }
        }
    }

    func anchor(position: Double, host: Double, for id: ObjectIdentifier) {
        lock.withLock {
            guard reply == id else { return }
            detector.anchor(position: position, host: host)
        }
    }

    func hold(_ id: ObjectIdentifier) {
        lock.withLock { if reply == id { detector.hold() } }
    }

    func ended(_ id: ObjectIdentifier) {
        let saved: (String, TalkDetector.Calibration, Float, Bool, Int)? = lock.withLock {
            guard reply == id else { return nil }
            reply = nil
            detector.end()
            guard let device else { return nil }
            return (device, detector.calibration, detector.echoLevel, detector.strict, alarms)
        }
        guard let (device, calibration, level, strict, alarms) = saved else { return }
        Self.save(calibration, for: device)
        let lag = calibration.lag.map { "\($0 * 10) ms" } ?? "not yet known"
        Log.note(String(format: "barge-in: echo %.0f dB, delay %@%@, %d pause%@", level, lag,
                        strict ? ", busy room" : "", alarms, alarms == 1 ? "" : "s"))
    }

    /// Vesper's voice comes back far below how loud she plays it (earbuds, or the speakers turned
    /// right down): then a voice it hears is the user's own, and pausing at once can be trusted.
    var echoQuiet: Bool { lock.withLock { detector.echoLevel < -25 } }

    /// The pause was for nothing (no words): it learns from the sound that set it off.
    func falseAlarm() {
        lock.withLock { detector.falseAlarm() }
    }

    /// Whether the mic has heard anything but Vesper in the last `seconds`.
    func heardVoice(within seconds: Double) -> Bool {
        let now = Self.clock
        return lock.withLock { now - detector.lastVoice < seconds }
    }

    func hear(_ frame: AudioFrame) {
        var samples = [Float](repeating: 0, count: frame.data.count / 2)
        frame.data.withUnsafeBytes { raw in
            for index in samples.indices {
                samples[index] = Float(Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32768
            }
        }
        var onset: Double?
        let call: (@MainActor @Sendable (TimeInterval) -> Void)? = lock.withLock {
            if abs(frame.time - next) > 0.05 { analyzer.reset() }
            next = frame.time + frame.duration
            samples.withUnsafeBufferPointer { buffer in
                analyzer.push(buffer) { bands, end in
                    let center = frame.time + Double(end) / 16_000 - 0.016
                    if let found = detector.hear(bands, at: center, speech: VoiceActivity.shared.speech(near: center)),
                       onset == nil { onset = found }
                }
            }
            if onset != nil { alarms += 1 }
            return onset == nil ? nil : handler
        }
        if let call, let onset { Task { @MainActor in call(onset) } }
    }

    private static func key(_ device: String) -> String { "bargeIn." + device }

    private static func load(_ device: String?) -> TalkDetector.Calibration? {
        guard let device, let data = UserDefaults.standard.data(forKey: key(device)) else { return nil }
        return try? JSONDecoder().decode(TalkDetector.Calibration.self, from: data)
    }

    private static func save(_ calibration: TalkDetector.Calibration, for device: String) {
        guard let data = try? JSONEncoder().encode(calibration) else { return }
        UserDefaults.standard.set(data, forKey: key(device))
    }
}

/// The default output device and its volume.
enum Output {
    static func current() -> (uid: String?, volume: Float?) {
        var id = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &id) == noErr,
              id != kAudioObjectUnknown else { return (nil, nil) }
        let uid = InputDevice(id: id, transport: 0, hasInput: false).uid
        for element in [kAudioObjectPropertyElementMain, 1] {
            var volume = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeDecibels,
                                                    mScope: kAudioDevicePropertyScopeOutput, mElement: element)
            var value: Float32 = 0
            size = UInt32(MemoryLayout<Float32>.size)
            if AudioObjectHasProperty(id, &volume), AudioObjectGetPropertyData(id, &volume, 0, nil, &size, &value) == noErr {
                return (uid, value)
            }
        }
        return (uid, nil)
    }
}
