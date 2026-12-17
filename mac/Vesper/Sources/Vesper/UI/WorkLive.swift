import AppKit

/// `--demo-live`: the real corner window, real Liquid Glass and the display's own frame rate,
/// driven by a fixed script of made-up tasks. No sessions, models, network, microphone or audio.
@MainActor
enum WorkLive {
    private static var overlay: Overlay?

    static func run() async -> Bool {
        guard let need = CardSnapshot.fixture("flow") else { return false }
        let state = OrbState()
        let work = BackgroundWork()
        let overlay = Overlay(state: state, work: work)
        Self.overlay = overlay
        overlay.onOpen = { work.open($0) }
        overlay.onClose = { if let id = work.openID { work.fold(id) } }
        overlay.onStop = { work.finish(BackgroundWork.computerID, failed: true) }

        func at(_ seconds: Double) async { try? await Task.sleep(for: .seconds(seconds)) }
        let ask = "ask:demo-webhook", review = "review:demo-player", waiting = "need:" + need.id

        await at(0.6)
        work.ask("demo-webhook", project: "user-apis", question: "Is the Meta webhook verified?", inPlace: false)
        await at(1.2)
        work.review("demo-player", project: "agent-player")
        await at(1.2)
        work.computer()
        await at(1.0)
        work.step("Opening Chrome", apps: ["chrome"])
        await at(1.6)
        work.step("Reading the window", apps: [])

        // An agent needs the user: the card falls in.
        await at(1.4)
        state.card = VesperCard(mode: .peek, needs: [need])
        overlay.showCard()
        await at(4.5)
        // "बाद में": the card folds back into an amber chip.
        overlay.hideCard()

        // Look inside the ask while it is still cooking, then the answer arrives.
        await at(2.0)
        work.step("Scrolling", apps: [])
        work.open(ask)
        await at(2.5)
        work.finish(ask, answer: "Yes. Meta accepted the verification challenge and the test event returned HTTP 200.", held: true)
        await at(3.5)
        work.fold(ask)

        // The review finishes with a verdict and falls in as a card, then widens into its panel.
        await at(1.5)
        if let verdict = demoVerdict { work.reviewed("demo-player", project: "agent-player", verdict: verdict) }
        await at(3.0)
        work.open(review)
        await at(4.0)
        work.fold(review)

        // Work finishing with nothing for the user glows once and dissolves into light.
        await at(1.5)
        work.finish(BackgroundWork.computerID)
        await at(1.5)
        work.finish(review)
        work.finish(waiting)

        // "गांधी जी का जन्म कब हुआ था": the answer balloons open from light, half the screen tall.
        await at(3.0)
        if let visual = WorkSnapshot.answerFixture("facts") {
            let id = work.answer(visual, spoken: "गांधी जी का जन्म 2 October 1869 को Porbandar, Gujarat में हुआ था।", linger: 9)
            await at(11.0)
            work.retire(id)
        }
        await at(5.0)
        Self.overlay = nil
        return true
    }

    private static var demoVerdict: Verdict? {
        let json = #"""
        {"verdict":"needs_work","title":"Timeline playback","headline":"Two playback issues need a fix",
         "summary":"","did":[],"verified":[],"unverified":[],"approve_message":"","redo_message":"","diagram":null,
         "issues":[{"severity":"high","what":"A late seek can restart a paused clip.","where":"Player.swift:84",
                    "fix":"Check playback state when the seek completes."},
                   {"severity":"medium","what":"The playhead skips the last frame.","where":"Timeline.swift:126",
                    "fix":"Clamp the final timestamp to the clip duration."}]}
        """#
        return try? JSONDecoder().decode(Verdict.self, from: Data(json.utf8))
    }
}
