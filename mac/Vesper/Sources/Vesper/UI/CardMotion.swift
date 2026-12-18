import SwiftUI

/// Both the live view and the offline frames sample this curve in seconds.
struct CardMotion {
    let slot: Int
    static let draw = 0.48
    static let reducedDuration = 0.14

    // The lower card travels roughly twice as far at the same acceleration.
    var delay: Double { slot == 0 ? 0 : 0.21 }
    var fall: Double { slot == 0 ? 1.0 / 3 : 0.46 }
    var landing: Double { delay + fall + 0.21 }

    func offset(time: Double, distance: CGFloat, reduced: Bool) -> CGFloat {
        if reduced { return -5 * max(0, 1 - max(0, time) / Self.reducedDuration) }
        let elapsed = max(0, time - delay)
        if elapsed < fall {
            let t = elapsed / fall
            return -distance * (1 - t * t)
        }
        // A single 8 pt rebound. Both position and velocity go to zero at rest.
        let t = min(1, (elapsed - fall) / 0.21)
        return -8 * 6.75 * t * (1 - t) * (1 - t)
    }
}

/// Only a transform changes during the drop. The final stack is laid out up front,
/// so a new item can slide behind the first without moving it or its hit targets.
struct CardDrop: ViewModifier {
    let motion: CardMotion
    let previewTime: Double?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var started = false

    func body(content: Content) -> some View {
        if let previewTime {
            frame(content, time: previewTime, reduced: false)
        } else {
            let duration = reduced ? CardMotion.reducedDuration : motion.landing
            KeyframeAnimator(initialValue: 0.0, trigger: started) { elapsed in
                frame(content, time: elapsed, reduced: reduced)
            } keyframes: { _ in
                LinearKeyframe(duration, duration: duration)
            }
            .onAppear { started = true }
        }
    }

    private func frame(_ content: Content, time: Double, reduced: Bool) -> some View {
        let motion = self.motion
        return content
            .visualEffect { view, proxy in
                let distance = proxy.frame(in: .named("notifications")).maxY + 16
                return view.offset(y: motion.offset(time: time, distance: distance, reduced: reduced))
            }
            // No text from the lower card should bleed through the upper glass. Once landed the
            // clip opens, so the card's shadow is never cut into a rectangle.
            .clipShape(Rectangle().inset(by: time >= (reduced ? CardMotion.reducedDuration : motion.landing) ? -60
                                                : motion.slot == 0 ? -16 : -10))
            .opacity(reduced ? min(1, max(0, time / CardMotion.reducedDuration)) : 1)
            .allowsHitTesting(time >= (reduced ? CardMotion.reducedDuration : motion.delay + motion.fall))
    }
}
