import Foundation

/// The speakers reach the mic. What Vesper just said can come back from Deepgram glued to
/// the start of the user's next words ("ठीक है, Chrome खोल रही हूं. नया tab खोलो"). That
/// leading run of her own words is cut off; what the user said stays.
enum Echo {
    static func strip(_ heard: String, spoken: String) -> String {
        let reply = spoken.split(whereSeparator: \.isWhitespace).map(key).filter { !$0.isEmpty }
        guard reply.count >= 2 else { return heard }
        let parts = heard.split(whereSeparator: \.isWhitespace)
        var next: Int?, matched = 0, misses = 0, cut = 0
        for (index, part) in parts.enumerated() {
            let word = key(part)
            if word.isEmpty { continue }
            // Her words come back in order, from anywhere in the reply; one may be misheard.
            let from = next ?? 0, to = next == nil ? reply.count : min(reply.count, from + 3)
            if let found = (from..<to).first(where: { same(reply[$0], word) }) {
                next = found + 1
                matched += 1
                misses = 0
                cut = index + 1
            } else {
                misses += 1
                if next == nil || misses > 1 { break }
            }
        }
        guard matched >= 2 else { return heard }
        return parts.dropFirst(cut).joined(separator: " ")
    }

    /// The longest run of heard words that aren't in what Vesper is saying: the user's own words
    /// heard over her reply, not her voice coming back.
    static func foreignRun(_ heard: String, spoken: String) -> Int {
        let reply = spoken.split(whereSeparator: \.isWhitespace).map(key).filter { !$0.isEmpty }
        var run = 0, longest = 0
        for part in heard.split(whereSeparator: \.isWhitespace) {
            let word = key(part)
            if word.isEmpty { continue }
            if reply.contains(where: { same($0, word) }) { run = 0 } else { run += 1; longest = max(longest, run) }
        }
        return longest
    }

    static func key(_ word: Substring) -> String {
        String(word.lowercased().unicodeScalars.compactMap { scalar -> Character? in
            switch scalar.value {
            case 0x0901: "\u{0902}"            // chandrabindu reads as anusvara: हूँ = हूं
            case 0x093C: nil                   // nukta: ज़ = ज
            default: CharacterSet.letters.contains(scalar) || CharacterSet.decimalDigits.contains(scalar)
                || CharacterSet.nonBaseCharacters.contains(scalar) ? Character(scalar) : nil
            }
        })
    }

    /// The same word, even when one side wrote it in Hindi script: "Chrome" and "क्रोम".
    static func same(_ a: String, _ b: String) -> Bool {
        if a == b { return true }
        // Deepgram writes some spoken words as numerals: her "too quiet" came back as "2 quiet".
        if let said = spokenAs[a], said.contains(b) { return true }
        if let said = spokenAs[b], said.contains(a) { return true }
        let x = Instant.sound(a)
        if x.count >= 2 && x == Instant.sound(b) { return true }
        // Short words ("hai", "diya") have too few consonants to compare by sound: compare
        // their spelling in Latin letters instead, so "है" is "hai" and "दिया" is "diya".
        let y = spelled(a)
        return y.count >= 2 && y == spelled(b)
    }

    /// Words a numeral can stand for when Deepgram writes what was said as a digit.
    private static let spokenAs: [String: Set<String>] = [
        "1": ["one", "won", "एक", "ek"], "2": ["two", "to", "too", "दो", "do"], "3": ["three", "तीन", "teen"],
        "4": ["four", "for", "चार", "char"], "5": ["five", "पांच", "पाँच", "paanch"], "6": ["six", "छह", "chhe"],
        "7": ["seven", "सात", "saat"], "8": ["eight", "ate", "आठ", "aath"], "9": ["nine", "नौ", "nau"],
        "10": ["ten", "दस", "das"]
    ].mapValues { Set($0.map { key($0[...]) }) }

    private static func spelled(_ word: String) -> String {
        var latin = word
        if !latin.allSatisfy(\.isASCII) {
            latin = latin.applyingTransform(.toLatin, reverse: false) ?? latin
            latin = latin.applyingTransform(.stripDiacritics, reverse: false) ?? latin
        }
        latin = latin.lowercased().replacingOccurrences(of: "ee", with: "i").replacingOccurrences(of: "oo", with: "u")
            .replacingOccurrences(of: "aa", with: "a")
        return latin.count > 2 && latin.hasSuffix("a") ? String(latin.dropLast()) : latin
    }
}
