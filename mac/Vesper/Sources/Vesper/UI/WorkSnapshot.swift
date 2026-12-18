import SwiftUI

/// No application, windows, services, audio or live sessions. The layout and
/// motion are shared with WorkLayer. Only the glass backdrop is simulated.
@MainActor
enum WorkSnapshot {
    private static let relay = CardRelay()

    private static var ask: WorkItem {
        WorkItem(kind: .ask, source: "webhook", project: "user-apis", title: "Is the Meta webhook verified?",
                 startedAt: .now.addingTimeInterval(-18))
    }

    private static var review: WorkItem {
        WorkItem(kind: .review, source: "player", project: "agent-player", title: "Timeline playback",
                 phase: .needsYou, startedAt: .now.addingTimeInterval(-46), finishedAt: .now,
                 result: "Two playback issues need a fix", verdict: "needs_work", issues: [
                    .init(severity: "high", what: "A late seek can restart a paused clip.", where: "Player.swift:84",
                          fix: "Check playback state when the seek completes."),
                    .init(severity: "medium", what: "The playhead skips the last frame.", where: "Timeline.swift:126",
                          fix: "Clamp the final timestamp to the clip duration.")
                 ])
    }

    private static var computer: WorkItem {
        WorkItem(kind: .computer, source: "mac", project: "Computer", title: "Working on your Mac",
                 startedAt: .now.addingTimeInterval(-12), steps: ["Opening Chrome", "Reading the window", "Scrolling"],
                 app: "Chrome", totalSteps: 5)
    }

    private static func waiting(_ need: NeedCard) -> WorkItem {
        WorkItem(kind: .need, source: need.id, project: need.project, title: "Waiting for you", phase: .needsYou)
    }

    private static var backdrop: some View {
        LinearGradient(colors: [Color(red: 0.43, green: 0.55, blue: 0.74), Color(red: 0.65, green: 0.76, blue: 0.87),
                                Color(red: 0.38, green: 0.63, blue: 0.70)], startPoint: .topLeading, endPoint: .bottomTrailing)
    }

    private static func label(_ item: WorkItem) -> some View { WorkLabel(item: item, relay: relay) }

    private static func content(_ item: WorkItem, panel: Bool, need: NeedCard?) -> some View {
        WorkDetail(item: item, panel: panel, card: need.map { VesperCard(mode: .overview, needs: [$0]) },
                   relay: relay, preview: true)
    }

    private static func render(_ scene: some View, scale: CGFloat = 2) -> CGImage? {
        let renderer = ImageRenderer(content: scene.environment(\.colorScheme, .dark))
        renderer.scale = scale
        return renderer.cgImage
    }

    private static func save(_ image: CGImage?, to url: URL) -> Bool {
        guard let image, let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            return false
        }
        return (try? data.write(to: url)) != nil
    }

    /// What the computer agent sends back, through the same decoder the app uses.
    static func answerFixture(_ kind: String) -> AnswerVisual? {
        let json: String
        switch kind {
        case "facts": json = #"{"kind":"facts","title":"Mahatma Gandhi","subtitle":"Leader of India's non-violent independence movement","symbol":"person.fill","facts":[{"label":"Born","value":"2 October 1869"},{"label":"Birthplace","value":"Porbandar, Gujarat"},{"label":"Full name","value":"Mohandas Karamchand Gandhi"},{"label":"Died","value":"30 January 1948, New Delhi"},{"label":"Known for","value":"Satyagraha, Salt March"},{"label":"Spouse","value":"Kasturba Gandhi"}]}"#
        case "timeline": json = #"{"kind":"timeline","title":"Gandhi's life","subtitle":"From Porbandar to independence","symbol":"clock","events":[{"when":"1869","what":"Born in Porbandar, Gujarat"},{"when":"1893","what":"Goes to South Africa as a lawyer"},{"when":"1915","what":"Returns to India"},{"when":"1930","what":"Leads the Salt March to Dandi"},{"when":"1942","what":"Launches Quit India"},{"when":"1948","what":"Assassinated in New Delhi"}]}"#
        case "compare": json = #"{"kind":"compare","title":"MacBook Air vs Pro","subtitle":"14-inch models, base configuration","symbol":"laptopcomputer","columns":["Air M5","Pro M5"],"rows":[{"label":"Price","values":["$1,099","$1,599"]},{"label":"Battery","values":["18 hours","24 hours"]},{"label":"Weight","values":["1.24 kg","1.55 kg"]},{"label":"Fan","values":["None","Active"]}]}"#
        case "numbers": json = #"{"kind":"numbers","title":"Bitcoin","subtitle":"Price right now","symbol":"bitcoinsign.circle","metrics":[{"label":"Price","value":67250,"unit":"$"},{"label":"24h change","value":2.4,"unit":"%"},{"label":"From high","value":67250,"max":73800,"unit":"$"}]}"#
        default: return nil
        }
        return AnswerVisual.split("बता रहा हूँ।\nVISUAL: " + json).visual
    }

    static func write(_ name: String, to path: String) -> Bool {
        guard let need = CardSnapshot.fixture("flow") else { return false }
        let file = URL(fileURLWithPath: path)
        if name == "chips" {
            var cooking = review
            cooking.phase = .cooking
            let stack = VStack(alignment: .trailing, spacing: 9) {
                ForEach([ask, cooking, computer]) { item in
                    let phase = item.kind == .ask ? 0.66 : item.kind == .review ? 0.29 : 0.46
                    WorkGlass(pose: WorkPose(sweep: phase), light: true, preview: true,
                              label: label(item), detail: EmptyView())
                }
            }
            return save(render(stack.padding(24).background(backdrop)), to: file)
        }
        var item: WorkItem
        switch name {
        case "panel-ask":
            item = ask
            item.phase = .done
            item.finishedAt = .now
            item.result = "Yes. Meta accepted the verification challenge. The test event reached the webhook and the server returned HTTP 200."
        case "panel-review": item = review
        case "panel-computer": item = computer
        case "panel-need": item = waiting(need)
        case let name where name.hasPrefix("answer-"):
            guard let visual = answerFixture(String(name.dropFirst(7))) else { return false }
            item = WorkItem(kind: .answer, source: "1", project: visual.title, title: visual.subtitle, phase: .done,
                            finishedAt: .now, result: "गांधी जी का जन्म 2 October 1869 को Porbandar, Gujarat में हुआ था।",
                            answer: visual)
        default: return false
        }
        let body = content(item, panel: true, need: need)
        guard let image = render(body) else { return false }
        let pose = WorkPose.rest(.panel, height: ceil(Double(image.height) / 2))
        let scene = WorkGlass(pose: pose, light: false, preview: true, tint: item.phase == .needsYou ? Theme.amber : nil,
                              label: EmptyView(), detail: body)
        return save(render(scene.padding(24).background(backdrop)), to: file)
    }

    private static func bitmap(_ width: Int, _ height: Int) -> CGContext? {
        CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                  space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue |
                    CGBitmapInfo.byteOrder32Little.rawValue)
    }

    /// One run at display cadence for timing, or a smaller, numbered PNG filmstrip.
    /// The same renderer is reused, so SwiftUI can retain the unchanged text and
    /// diagram just as it does between frames on screen.
    static func frames(folder: String?, only: String?) -> Bool {
        let directory = folder.map { URL(fileURLWithPath: $0, isDirectory: true) }
        if let directory,
           (try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)) == nil { return false }
        guard let need = CardSnapshot.fixture("choice") else { return false }
        var rendered = 0
        for (index, motion) in WorkMotion.allCases.enumerated() where only == nil || only == motion.rawValue {
            let panel = [.expand, .collapse, .widen].contains(motion)
            let detail = panel || [.fall, .fold].contains(motion)
            var item = detail ? waiting(need) : ask
            if [.glow, .dissolve].contains(motion) { item.phase = .done }
            let body = content(item, panel: panel, need: need)
            guard let still = render(body, scale: 1), let compact = render(content(item, panel: false, need: need), scale: 1)
            else { return false }
            let card = WorkPose.rest(.card, height: Double(compact.height))
            let expanded = WorkPose.rest(.panel, height: Double(still.height))
            let origin: WorkPose = switch motion {
            case .fold, .widen: card
            case .collapse: expanded
            default: WorkPose()
            }
            let end: WorkPose = switch motion {
            case .fall: card
            case .expand, .widen: expanded
            default: WorkPose()
            }
            let duration = motion.duration()
            let count = directory == nil ? Int(ceil(duration * 120)) : motion == .cook ? 10 : Int(ceil(duration * 30))
            let width = max(origin.size.width, end.size.width) + 64
            let height = max(origin.size.height, end.size.height) + 70
            let chip = label(item)
            func frame(_ pose: WorkPose) -> some View {
                WorkGlass(pose: pose, light: motion == .cook, preview: true,
                          label: chip, detail: detail ? body : nil)
                    .frame(width: width - 64, height: height - 70, alignment: .topTrailing)
                    .padding(.horizontal, 32).padding(.top, 42).padding(.bottom, 28)
                    .environment(\.colorScheme, .dark)
            }
            let renderer = ImageRenderer(content: frame(origin))
            renderer.scale = 2
            guard let first = renderer.cgImage,
                  let buffer = bitmap(first.width, first.height) else { return false }
            buffer.scaleBy(x: 2, y: 2)
            // WindowServer retains the desktop. Keep a matching static bitmap
            // and restore it before each transparent frame.
            ImageRenderer(content: backdrop.frame(width: width, height: height)).render(rasterizationScale: 2) {
                _, paint in paint(buffer)
            }
            guard let pixels = buffer.data else { return false }
            let base = Data(bytes: pixels, count: buffer.bytesPerRow * buffer.height)
            func draw(_ pose: WorkPose) {
                base.copyBytes(to: pixels.assumingMemoryBound(to: UInt8.self), count: base.count)
                renderer.content = frame(pose)
                renderer.render(rasterizationScale: 2) { _, paint in paint(buffer) }
                buffer.flush()
            }
            draw(origin)
            var times: [Double] = []
            for i in 0...count {
                let ok = autoreleasepool {
                    let start = ProcessInfo.processInfo.systemUptime
                    let t = Double(i) * duration / Double(count)
                    // Paint directly into a bitmap. Merely asking for cgImage can
                    // defer most of the work until someone reads the pixels.
                    draw(motion.sample(t, from: origin, to: end))
                    times.append((ProcessInfo.processInfo.systemUptime - start) * 1000)
                    if let directory {
                        let name = String(format: "%02d-%@-%03d.png", index + 1, motion.rawValue, i)
                        return save(buffer.makeImage(), to: directory.appendingPathComponent(name))
                    }
                    return true
                }
                guard ok else { return false }
            }
            let average = times.reduce(0, +) / Double(times.count)
            print(String(format: "%@  %d frames @%.0fx  avg %.3f ms  worst %.3f ms",
                         motion.rawValue, times.count, renderer.scale, average, times.max() ?? 0))
            rendered += times.count
        }
        return rendered > 0
    }
}
