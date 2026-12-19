import Foundation

/// One look at the screen for one turn: taken as the user starts speaking (or presses Fn), so
/// "yahan" means where they were looking, then read by whichever brain the turn reaches. A brain
/// waits for it only briefly: a slow look is skipped rather than slowing the answer.
@MainActor
final class ScreenLook {
    let asked = ProcessInfo.processInfo.systemUptime
    private(set) var snapshot: ScreenSnapshot?
    private var waiters: [Int: CheckedContinuation<ScreenSnapshot?, Never>] = [:]
    private var next = 0

    init(picture: Bool = true) {
        Task { [weak self] in
            let snapshot = await ScreenContext.capture(picture: picture)
            self?.finish(snapshot)
        }
    }

    /// A look already taken, for tests.
    init(snapshot: ScreenSnapshot) {
        self.snapshot = snapshot
    }

    var age: TimeInterval { ProcessInfo.processInfo.systemUptime - asked }

    private func finish(_ value: ScreenSnapshot) {
        snapshot = value
        for waiter in waiters.values { waiter.resume(returning: value) }
        waiters = [:]
    }

    /// The snapshot, waiting at most `seconds` for it.
    func value(within seconds: Double) async -> ScreenSnapshot? {
        if let snapshot { return snapshot }
        next += 1
        let id = next
        return await withCheckedContinuation { continuation in
            waiters[id] = continuation
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(seconds))
                self?.expire(id)
            }
        }
    }

    private func expire(_ id: Int) {
        waiters.removeValue(forKey: id)?.resume(returning: nil)
    }
}
