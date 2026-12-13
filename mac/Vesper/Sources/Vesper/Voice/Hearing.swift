import Foundation

/// Hands-free, the mic hears the whole room: a TV, people talking, a call on speaker. Speech
/// counts as a request only when it is the user talking to Vesper:
/// - addressed: it has the name, or it began while Vesper was waiting for an answer (just woken,
///   just spoke or acted), or it is the user's own voice at the Mac (within 6 dB of how loud they
///   usually are, or louder) while the conversation is open. A TV or a voice across the room
///   needs the name; side talk at the Mac reaches the reflex, which drops what isn't for Vesper.
/// - clear: well above the room's own level and close to the user's usual loudness, so a voice
///   across the room or out of a speaker doesn't count.
/// - sure: Deepgram was confident of the words; noise comes back as unsure fragments.
/// Push-to-talk skips all of this: holding the key is the user's own word.
struct Hearing: Sendable {
    enum Verdict: String, Sendable {
        case accept
        case unaddressed = "not addressed"
        case quiet = "too quiet"
        case unsure = "unsure words"
    }

    /// How long Vesper listens without the name after waking, a reply or an action.
    static let window: TimeInterval = 10
    /// The quietest speech that can ever count: -40 dBFS. Low on purpose: a soft-spoken user at
    /// the Mac must never be cut off. Whether the words were meant for Vesper does most of the work.
    static let minimum: Float = 0.01
    /// Unnamed words Deepgram is less sure of than this are room noise.
    static let sure = 0.5
    /// At least half as loud as their usual voice (-6 dB): someone talking at the Mac. The user
    /// talks on in a conversation without the name; 10 s after a reply was far too short.
    static let near: Float = 0.5

    /// The user's usual level, learned from turns that are surely theirs (the name, push-to-talk).
    var voice: Float = 0.035

    /// 6 dB above the room and at most 12 dB below their usual voice; the name (or "stop") gets
    /// 2 dB more slack on each, since it is already a sign the words are meant for Vesper. (10 dB
    /// over a -31 dBFS room asked for -21 dBFS and threw away the user's own -22 dBFS requests.)
    func needed(floor: Float, named: Bool) -> Float {
        max(Self.minimum, floor * (named ? 1.6 : 2.0), voice * (named ? 0.2 : 0.25))
    }

    /// `started` and `openUntil` are host-time seconds, like `AudioFrame.time`.
    func verdict(named: Bool, halt: Bool = false, started: TimeInterval, openUntil: TimeInterval,
                 level: Float, floor: Float, confidence: Double? = nil) -> Verdict {
        if !named && !halt && started > openUntil && level < voice * Self.near { return .unaddressed }
        if level < needed(floor: floor, named: named || halt) { return .quiet }
        if !named && !halt, let confidence, confidence < Self.sure { return .unsure }
        return .accept
    }

    mutating func learn(_ level: Float) {
        guard level >= Self.minimum else { return }
        voice = min(0.2, max(0.02, voice * 0.8 + level * 0.2))
    }

    /// How loud an utterance was: the 90th percentile of its 10 ms frames, so a few loud
    /// syllables count and the silence between words doesn't drag it down.
    static func level(_ frames: [AudioFrame]) -> Float {
        let values = frames.map(\.rms).sorted()
        guard !values.isEmpty else { return 0 }
        return values[min(values.count - 1, Int(Double(values.count) * 0.9))]
    }

    static func dB(_ level: Float) -> Int {
        Int((20 * log10(Double(max(level, 0.000_001)))).rounded())
    }
}

/// The room's own level: the quietest half-seconds of the last thirty (a fan, a TV, far talk).
/// A low percentile over a long stretch, so the user talking most of the time doesn't count as
/// the room (that once put the "room" at -31 dBFS and a -23 dBFS request was "too quiet").
/// The caller leaves Vesper's own voice out, or a reply would raise it.
struct RoomLevel: Sendable {
    private var means: [Float] = []
    private var sum: Float = 0
    private var count = 0
    private var started: TimeInterval?

    mutating func add(_ frame: AudioFrame) {
        if let started, frame.time - started >= 0.5 {
            means.append(sum / Float(max(count, 1)))
            if means.count > 60 { means.removeFirst() }
            sum = 0
            count = 0
            self.started = nil
        }
        if started == nil { started = frame.time }
        sum += frame.rms
        count += 1
    }

    var floor: Float {
        guard !means.isEmpty else { return 0.003 }
        let sorted = means.sorted()
        return sorted[Int(Double(sorted.count - 1) * 0.1)]
    }
}
