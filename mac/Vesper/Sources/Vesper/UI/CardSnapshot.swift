import SwiftUI

/// Deterministic fixtures use the real reader decoder and view. They never boot
/// the assistant, fetch a session, capture the desktop or access the clipboard.
@MainActor
enum CardSnapshot {
    static func fixture(_ kind: String) -> NeedCard? {
        let project: String
        let minutes: Int
        let options: [String]
        let response: String
        switch kind {
        case "flow":
            project = "user-apis"
            minutes = 2
            options = []
            response = #"""
            {"say":"Connect Meta.","ask":"Connect Meta to the workflow","guide":true,
             "link":"https://developers.facebook.com/apps/","steps":["Select the app","Create a system user"],
             "visual":{"kind":"flow","title":"Connection path","nodes":[
              {"label":"Meta app","state":"done"},{"label":"System user","state":"now"},
              {"label":"Token · 60 days","state":"todo"},{"label":"Test number","state":"todo"},
              {"label":"Workflow","state":"todo"}]}}
            """#
        case "choice":
            project = "doubt-platform"
            minutes = 5
            options = ["Run pilot: invite 30 tutors", "Launch to all: invite all 420 tutors"]
            response = #"""
            {"say":"Choose a rollout.","ask":"Who gets the new review flow?",
             "visual":{"kind":"choice","title":"Rollout options","options":[
              {"label":"Pilot group","note":"30 tutors first, then review feedback.","recommended":true},
              {"label":"All tutors","note":"All 420 tutors get access today.","recommended":false}]}}
            """#
        case "numbers":
            project = "search-index"
            minutes = 8
            options = ["Continue: finish the import", "Pause: stop the import"]
            response = #"""
            {"say":"Continue the import?","ask":"Finish the catalog import?",
             "visual":{"kind":"numbers","title":"Import progress","metrics":[
              {"label":"Batches","value":42,"max":45,"unit":""},
              {"label":"Budget used","value":68,"max":90,"unit":"$"},
              {"label":"Time left","value":12,"unit":"min"}]}}
            """#
        case "steps":
            project = "video-studio"
            minutes = 1
            options = []
            response = #"""
            {"say":"Approve the preview.","ask":"Approve the final video cut","guide":true,
             "steps":["Open the private review page.","Check the new ending at 01:42.","Select Approve to release the export."],
             "link":"https://example.org/review","visual":null}
            """#
        case "key":
            project = "doubt-platform"
            minutes = 3
            options = []
            response = #"""
            {"say":"Add the voice key.","ask":"Add the ElevenLabs API key","guide":true,
             "steps":["Open ElevenLabs settings.","Create an API key and copy it."],
             "link":"https://elevenlabs.io/app/settings/api-keys","secret":{"name":"ELEVENLABS_API_KEY","file":".env"}}
            """#
        default: return nil
        }
        guard let reading = NeedReader.decode(response), kind == "steps" || kind == "key" || reading.visual != nil else { return nil }
        let now = Date().timeIntervalSince1970 * 1_000
        let json: [String: Any] = ["id": kind, "projectName": project, "status": "needs_you",
                                   "updatedAt": now - Double(minutes) * 60_000,
                                   "brief": ["needs_you": ["ask": reading.ask, "options": options]]]
        guard let data = try? JSONSerialization.data(withJSONObject: json),
              let session = try? JSONDecoder().decode(Session.self, from: data) else { return nil }
        var need = NeedCard(session: session)
        need.reading = reading
        return need
    }

    static func write(to path: String) async -> Bool {
        let url = URL(fileURLWithPath: path)
        let args = CommandLine.arguments
        if let flag = args.firstIndex(of: "--fixture") {
            if flag + 1 < args.count {
                let kind = args[flag + 1]
                if kind == "stack" {
                    let needs = ["flow", "choice", "numbers", "steps"].compactMap(fixture)
                    guard needs.count == 4 else { return false }
                    return render(view(.notifications(needs, over: nil)), to: url)
                }
                guard let need = fixture(kind) else { return false }
                return render(view(VesperCard(mode: .overview, needs: [need])), to: url)
            }
            let needs = ["flow", "choice", "numbers", "steps", "key"].compactMap(fixture)
            guard needs.count == 5 else { return false }
            let sheet = HStack(alignment: .top, spacing: 0) {
                ForEach(needs) { need in view(VesperCard(mode: .overview, needs: [need])) }
            }
            return render(sheet, to: url)
        }
        guard let sessions = try? await API.sessions() else { return false }
        let needs = sessions.filter { $0.signal == .needsYou }
            .sorted { ($0.updatedAt ?? 0) > ($1.updatedAt ?? 0) }.map(NeedCard.init)
        guard !needs.isEmpty else { return false }
        return render(view(.notifications(needs, over: nil)), to: url)
    }

    static func fall(into folder: String) -> Bool {
        let url = URL(fileURLWithPath: folder, isDirectory: true)
        guard (try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)) != nil,
              let first = fixture("flow"), let second = fixture("choice") else { return false }
        let stack = VesperCard.notifications([first, second], over: nil)
        for frame in 0...28 {
            let time = Double(frame) / 24
            let file = url.appendingPathComponent(String(format: "fall-%02d.png", frame))
            let scene = view(stack, time: time)
                .frame(width: 560, height: 660, alignment: .topTrailing)
                .clipped()
            guard render(scene, to: file) else { return false }
        }
        return true
    }

    private static func view(_ card: VesperCard, time: Double = 2) -> some View {
        let state = OrbState()
        state.card = card
        return CardView(state: state, relay: CardRelay(), previewTime: time)
    }

    private static func render(_ view: some View, to url: URL) -> Bool {
        let backdrop = LinearGradient(colors: [Color(red: 0.63, green: 0.76, blue: 0.87),
                                               Color(red: 0.80, green: 0.86, blue: 0.89),
                                               Color(red: 0.56, green: 0.72, blue: 0.76)],
                                      startPoint: .topLeading, endPoint: .bottomTrailing)
        let renderer = ImageRenderer(content: view.background(backdrop).environment(\.colorScheme, .dark))
        renderer.scale = 2
        guard let image = renderer.cgImage,
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { return false }
        return (try? data.write(to: url)) != nil
    }
}
