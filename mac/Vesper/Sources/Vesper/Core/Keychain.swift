import Foundation
import Security

enum Keychain {
    /// The keys were stored with /usr/bin/security, which stays on their access list.
    /// Reading through it means no "allow access" prompt after every ad-hoc rebuild.
    /// The value only passes through a pipe: never a file, argument or log.
    @concurrent
    static func password(service: String) async -> String? {
        let tool = Process()
        tool.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        tool.arguments = ["find-generic-password", "-s", service, "-a", "vesper", "-w"]
        let output = Pipe()
        tool.standardOutput = output
        tool.standardError = FileHandle.nullDevice
        do { try tool.run() } catch { return nil }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        tool.waitUntilExit()
        guard tool.terminationStatus == 0 else { return nil }
        return firstText(String(data: data, encoding: .utf8))
    }
}

struct VoiceCredentials: Sendable {
    let elevenLabs = Task { await Keychain.password(service: "vesper-elevenlabs") }
    let deepgram = Task { await Keychain.password(service: "vesper-deepgram") }
}
