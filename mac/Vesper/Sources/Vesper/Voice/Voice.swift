import Foundation

/// Deep Indian male voices first: the user wants an Indian accent speaking Hinglish.
enum Voice: String, CaseIterable, Sendable {
    case taksh = "qDuRKMlYmrm8trt5QyBn"
    case harsh = "HTUuC7OeeEt6OL5fViVe"
    case rudra = "vIdhHAZdn1bGjKe1dFw8"
    case ajay = "YBBkra773die41zqs6qu"
    case dev = "guY3nUsi6hCZ041tPabp"
    case gaurav = "3LeCGabFP6aWC1JfuN45"
    case george = "JBFqnCBsd6RMkjVDRZzb"
    case ananya = "fG9s0SXJb213f4UxVHyG"
    case sarah = "EXAVITQu4vr4xnSDxMaL"
    case alice = "Xb7hH8MSUJpSbSDYk0k2"

    var name: String {
        switch self {
        case .taksh: "Taksh (deep, calm)"
        case .harsh: "Harsh (resonant, serious)"
        case .rudra: "Rudra (intense)"
        case .ajay: "Ajay (deep narrator)"
        case .dev: "Dev (sharp, energetic)"
        case .ananya: "Ananya"
        case .sarah: "Sarah"
        case .alice: "Alice"
        case .gaurav: "Gaurav (warm)"
        case .george: "George (British)"
        }
    }

    static func selected(_ storedID: String?) -> Voice {
        storedID.flatMap(Voice.init(rawValue:)) ?? .taksh
    }
}

private struct Speech: Encodable {
    struct Settings: Encodable { let stability, similarity_boost, speed: Double }
    let text: String
    var model_id: String?
    var language_code: String?
    var voice_settings: Settings?
}

/// Both tries are the same Indian voice; a different accent never stands in for it.
enum CloudVoice: Equatable, Sendable {
    case elevenLabs(Voice)
    /// One more try on the older flash model when v4 turbo fails (network, rate limit).
    case elevenLabsRetry(Voice)

    // When there are no more remote providers the speaker uses an Indian Apple voice.
    var fallback: CloudVoice? {
        switch self {
        case .elevenLabs(let voice): .elevenLabsRetry(voice)
        case .elevenLabsRetry: nil
        }
    }

    var name: String {
        switch self {
        case .elevenLabs: "elevenlabs v4 turbo"
        case .elevenLabsRetry: "elevenlabs flash"
        }
    }

    func credential(in credentials: VoiceCredentials) -> Task<String?, Never> {
        credentials.elevenLabs
    }

    func request(text: String, key: String) throws -> URLRequest {
        let (voice, model) = switch self {
        // Measured 2026-12-16 on a real Devanagari reply with Taksh: v4 turbo reached first audio
        // as fast as flash (median 342 vs 393 ms) and held full stops for ~0.4 s instead of ~0.8 s.
        case .elevenLabs(let voice): (voice, "eleven_v4_turbo")
        case .elevenLabsRetry(let voice): (voice, "eleven_flash_v2_5")
        }
        let url = URL(string: "https://api.elevenlabs.io/v1/text-to-speech/\(voice.rawValue)/stream?output_format=pcm_24000")!
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue(key, forHTTPHeaderField: "xi-api-key")
        request.setValue("audio/pcm", forHTTPHeaderField: "Accept")
        // Replies are Hinglish with Hindi in Devanagari: written in English letters the voice guessed at
        // vowel length and stress and sounded broken. "hi" also stops it guessing the language per reply.
        // Below 0.6 stability it also repeated words and added a few made-up ones at the end.
        var body = Speech(text: text, model_id: model, language_code: "hi")
        body.voice_settings = .init(stability: 0.6, similarity_boost: 0.8, speed: 1.05)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }
}
