import AppKit

@main
struct VesperMain {
    @MainActor
    static func main() {
        // The computer agent's PreToolUse hook and its Mac tools run as this binary.
        if CommandLine.arguments.contains("--guard") { Guard.run() }
        if CommandLine.arguments.contains("--mac-tools") { MacServer.run() }
        // Jost and JetBrains Mono, before any view is made.
        Typeface.register()
        if CommandLine.arguments.contains("--selftest") {
            exit(SelfTest.run() ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if let index = CommandLine.arguments.firstIndex(of: "--turn"), index + 2 < CommandLine.arguments.count {
            let turns = CommandLine.arguments[index + 1], path = CommandLine.arguments[index + 2]
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            Task { @MainActor in exit(await TurnTest.run(turns, writingTo: path) ? EXIT_SUCCESS : EXIT_FAILURE) }
            application.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--hear"), index + 2 < CommandLine.arguments.count {
            let clip = CommandLine.arguments[index + 1], path = CommandLine.arguments[index + 2]
            Task { @MainActor in exit(await HearTest.run(clip, writingTo: path) ? EXIT_SUCCESS : EXIT_FAILURE) }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--agent-test"), index + 2 < CommandLine.arguments.count {
            // `open -n Vesper.app --args --agent-test "settings khol" out.txt`: one request to the
            // computer agent as Vesper.app itself, so its Accessibility permission applies.
            let request = CommandLine.arguments[index + 1], path = CommandLine.arguments[index + 2]
            Task { @MainActor in exit(await AgentTest.run(request, writingTo: path) ? EXIT_SUCCESS : EXIT_FAILURE) }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--need"), index + 1 < CommandLine.arguments.count {
            // `Vesper --need <session id prefix>`: what Vesper would say and show for a waiting agent.
            let prefix = CommandLine.arguments[index + 1]
            Task { @MainActor in
                guard let agent = ComputerAgent.Configuration() else { exit(EXIT_FAILURE) }
                let request: String
                if prefix.hasPrefix("text:") { // a made-up agent message, for trying the reader
                    var details = SessionDetails()
                    details.agent_last_messages = [String(prefix.dropFirst(5))]
                    request = NeedReader.request(project: "demo-project", need: "", details: details)
                } else {
                    guard let sessions = try? await API.sessions(),
                          let session = sessions.first(where: { $0.id.hasPrefix(prefix) }) else { exit(EXIT_FAILURE) }
                    let details = await SessionDetails.fetch(session)
                    request = NeedReader.request(project: firstText(session.projectName) ?? "Agent",
                                                 need: NeedCard(session: session).ask, details: details)
                }
                let started = Date()
                let reply = try? await NeedReader.brain.ask(request, path: agent.claude, model: agent.model)
                guard let reading = reply.flatMap(NeedReader.decode) else { print("no reading"); exit(EXIT_FAILURE) }
                print("\(Int(-started.timeIntervalSinceNow * 1000)) ms\nsay: \(reading.say)\nask: \(reading.ask)")
                for step in reading.steps { print("step: \(step)") }
                print("secret: \(reading.secret.map { "\($0.name) -> \($0.file)" } ?? "none")")
                print("link: \(reading.link?.absoluteString ?? "none")  guide: \(reading.guide)")
                exit(EXIT_SUCCESS)
            }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--gate-test"), index + 2 < CommandLine.arguments.count {
            // A muted run of the room-noise gate: see GateTest.
            let arguments = CommandLine.arguments
            let clip = arguments[index + 1], path = arguments[index + 2]
            let expect = arguments.firstIndex(of: "--expect").flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
                .map { $0.split(separator: ",").compactMap { Double($0) } } ?? [0]
            let wake = arguments.contains("--wake")
            Task { @MainActor in
                exit(await GateTest.run(clip, writingTo: path, wake: wake, expect: expect,
                                        early: arguments.contains("--early")) ? EXIT_SUCCESS : EXIT_FAILURE)
            }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--speak-test"), index + 1 < CommandLine.arguments.count {
            // `Vesper --speak-test "<words>" [--muted] [--stalls]`: one real ElevenLabs reply through the real
            // player. --muted plays at zero volume (the player's clock still runs, so gaps still count);
            // --stalls freezes the main thread for 250 ms every 400 ms, like a busy UI.
            let words = CommandLine.arguments[index + 1]
            PCMPlayback.muted = CommandLine.arguments.contains("--muted")
            Log.mirror(to: "/dev/stdout")
            if CommandLine.arguments.contains("--stalls") {
                Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in usleep(250_000) }
            }
            let speaker = Speaker(credentials: VoiceCredentials())
            let began = ProcessInfo.processInfo.systemUptime
            speaker.say(words, voice: .taksh, started: {
                Log.note("first sound")
                // --hold: paused 1 s into the sound for 1.5 s, as when the user talks over it.
                guard CommandLine.arguments.contains("--hold") else { return }
                Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { _ in
                    MainActor.assumeIsolated { speaker.hold() }
                    Log.note("held")
                    Timer.scheduledTimer(withTimeInterval: 1.5, repeats: false) { _ in
                        MainActor.assumeIsolated { speaker.resume() }
                        Log.note("resumed")
                    }
                }
            }) {
                Log.note(String(format: "finished after %.1f s", ProcessInfo.processInfo.systemUptime - began))
                exit(EXIT_SUCCESS)
            }
            RunLoop.main.run()
        }
        let arguments = CommandLine.arguments
        func argument(_ flag: String) -> String? {
            guard let i = arguments.firstIndex(of: flag), arguments.indices.contains(i + 1) else { return nil }
            return arguments[i + 1]
        }
        if arguments.contains("--snapshot-work") {
            guard let file = argument("--snapshot-work"), let fixture = argument("--fixture") else { exit(EXIT_FAILURE) }
            exit(WorkSnapshot.write(fixture, to: file) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if arguments.contains("--demo-live") {
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            Task { @MainActor in exit(await WorkLive.run() ? EXIT_SUCCESS : EXIT_FAILURE) }
            application.run()
        }
        if arguments.contains("--demo-work") || arguments.contains("--work-cost") {
            let folder = argument("--demo-work")
            guard folder != nil || arguments.contains("--work-cost") else { exit(EXIT_FAILURE) }
            exit(WorkSnapshot.frames(folder: folder, only: argument("--motion")) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if let index = CommandLine.arguments.firstIndex(of: "--snapshot-card"), index + 1 < CommandLine.arguments.count {
            let path = CommandLine.arguments[index + 1]
            Task { @MainActor in exit(await CardSnapshot.write(to: path) ? EXIT_SUCCESS : EXIT_FAILURE) }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--live-test"), index + 1 < CommandLine.arguments.count {
            let id = CommandLine.arguments[index + 1]
            Task { @MainActor in
                let sessions = (try? await API.sessions()) ?? []
                guard let session = sessions.first(where: { $0.id.hasPrefix(id) }) else { print("no session \(id)"); exit(1) }
                print(await LiveSession.dryRun(session))
                exit(0)
            }
            RunLoop.main.run()
        }
        if CommandLine.arguments.contains("--aec-live-test") {
            Task { @MainActor in exit(await EchoTest.live(CommandLine.arguments) ? EXIT_SUCCESS : EXIT_FAILURE) }
            RunLoop.main.run()
        }
        if CommandLine.arguments.contains("--aec-test") {
            Task { @MainActor in exit(await EchoTest.run(CommandLine.arguments) ? EXIT_SUCCESS : EXIT_FAILURE) }
            RunLoop.main.run()
        }
        if CommandLine.arguments.contains("--speaker-test") {
            exit(SpeakerCheck.run(CommandLine.arguments) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if CommandLine.arguments.contains("--vad-test") {
            exit(SileroCheck.run(CommandLine.arguments) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if CommandLine.arguments.contains("--barge-eval") {
            exit(BargeEval.run(CommandLine.arguments) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        if let index = CommandLine.arguments.firstIndex(of: "--ask-test"), index + 3 < CommandLine.arguments.count {
            // `Vesper --ask-test <session id> <cwd> "question"`: a read-only copy of that session
            // answers, as "X se pooch" does; nothing is saved and the session itself is untouched.
            let arguments = CommandLine.arguments
            Task {
                guard let agent = ComputerAgent.Configuration() else { print("no claude"); exit(EXIT_FAILURE) }
                let start = Date()
                do {
                    let answer = try await SessionAsk.ask(arguments[index + 3], session: arguments[index + 1],
                                                          cwd: arguments[index + 2], claude: agent.claude,
                                                          inPlace: arguments.contains("--in-place"))
                    print(String(format: "%.1f s: %@", Date().timeIntervalSince(start), answer))
                    exit(EXIT_SUCCESS)
                } catch {
                    print(String(format: "%.1f s: failed (%@)", Date().timeIntervalSince(start), "\(error)"))
                    exit(EXIT_FAILURE)
                }
            }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--reflex-test"), index + 1 < CommandLine.arguments.count {
            // `Vesper --reflex-test "calculator khol ||| bhai ek naya"`: the reflex's answer and its time,
            // first as early words ("still speaking"), then as final words. Nothing is done on the Mac.
            let phrases = CommandLine.arguments[index + 1].components(separatedBy: "|||")
                .map { $0.trimmingCharacters(in: .whitespaces) }
            Task {
                guard let agent = ComputerAgent.Configuration() else { print("no claude"); exit(EXIT_FAILURE) }
                print("fast path: \(GroqAPI.route().map { "groq \($0.model)" } ?? "off, Claude only")")
                for text in phrases {
                    for speaking in [true, false] {
                        let request = Reflex.request(text, opened: nil, speaking: speaking)
                        let start = Date()
                        let reply = try? await (speaking ? Reflex.early : Reflex.brain).ask(request, path: agent.claude, model: agent.model)
                        let ms = Int(Date().timeIntervalSince(start) * 1000)
                        let outcome = reply.flatMap(Reflex.decode).map { "\($0)" } ?? "no reply"
                        print("\(speaking ? "early" : "final") \(ms) ms  \(text)  →  \(outcome)")
                    }
                }
                exit(EXIT_SUCCESS)
            }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--route"), index + 1 < CommandLine.arguments.count {
            // `Vesper --route "calculator khol ||| doubt wala dikha"`: which path each phrase takes, no model call.
            var apps = Set(MacTools.installedApps().compactMap { name, url in
                Safety.blocked(bundleID: MacTools.bundleID(of: url)) ? nil : name
            })
            apps.formUnion(MacTools.aliases.keys)
            let projects = CommandLine.arguments.dropFirst(index + 2).first?.split(separator: ",").map(String.init) ?? []
            for phrase in CommandLine.arguments[index + 1].components(separatedBy: "|||") {
                let text = phrase.trimmingCharacters(in: .whitespaces)
                let reading = Instant.read(text, projects: projects, apps: apps)
                let instant = reading.map { "instant \($0.action)\($0.pure ? " (pure)" : "")" }
                let command = VoiceCommand.interpret(text, sessionID: nil, projects: projects)
                let direct = command == .question && !Instant.aboutSessions(text, projects: projects) ? "computer directly" : "planner"
                print("\(text)  →  \([instant, reading?.pure == true ? nil : direct].compactMap { $0 }.joined(separator: " + "))")
            }
            exit(EXIT_SUCCESS)
        }
        if let index = CommandLine.arguments.firstIndex(of: "--plan"), index + 1 < CommandLine.arguments.count {
            // `Vesper --plan "kya pending hai"`: what Vesper would do, without doing it.
            let said = CommandLine.arguments[index + 1]
            Task { @MainActor in
                guard let route = Brain.Configuration().route, let sessions = try? await API.sessions() else { exit(EXIT_FAILURE) }
                let request = Orchestrator.request(said, sessions: sessions, screen: .init(), history: [])
                do {
                    let plan = try await Brain.plan(request, via: route)
                    print("say:", plan.say)
                    for step in plan.actions {
                        let project = sessions.first { $0.id == step.session_id }?.projectName ?? ""
                        print("  \(step.type) \(project) \(step.text)")
                    }
                    exit(EXIT_SUCCESS)
                } catch {
                    print("failed:", error)
                    exit(EXIT_FAILURE)
                }
            }
            RunLoop.main.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--demo-card"), index + 1 < CommandLine.arguments.count {
            let folder = CommandLine.arguments[index + 1]
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            Task { @MainActor in exit(await CardDemo.run(into: folder) ? EXIT_SUCCESS : EXIT_FAILURE) }
            application.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--demo-ui"), index + 1 < CommandLine.arguments.count {
            let folder = CommandLine.arguments[index + 1]
            // The default demo is offline. Keep the previous desktop capture opt-in.
            if !CommandLine.arguments.contains("--live") {
                exit(CardSnapshot.fall(into: folder) ? EXIT_SUCCESS : EXIT_FAILURE)
            }
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            Task { @MainActor in exit(await CardDemo.ui(into: folder) ? EXIT_SUCCESS : EXIT_FAILURE) }
            application.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--demo-stage"), index + 1 < CommandLine.arguments.count {
            let folder = CommandLine.arguments[index + 1]
            let application = NSApplication.shared
            application.setActivationPolicy(.accessory)
            Task { @MainActor in exit(await CardDemo.stage(into: folder) ? EXIT_SUCCESS : EXIT_FAILURE) }
            application.run()
        }
        if let index = CommandLine.arguments.firstIndex(of: "--snapshot-orb"), index + 1 < CommandLine.arguments.count {
            exit(OrbSnapshot.write(to: CommandLine.arguments[index + 1]) ? EXIT_SUCCESS : EXIT_FAILURE)
        }
        let application = NSApplication.shared
        let delegate = AppDelegate()
        application.setActivationPolicy(.accessory)
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }
}
