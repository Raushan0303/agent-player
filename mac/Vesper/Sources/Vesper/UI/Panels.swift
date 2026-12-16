import AppKit
import MetalKit
import SwiftUI

@MainActor
final class FloatingPanel: NSPanel {
    /// Only the card, and only while it has a key field: clicking the field takes the typing
    /// without bringing Vesper forward. Buttons never need it.
    var keyable = false
    override var canBecomeKey: Bool { keyable }
    override var canBecomeMain: Bool { false }
    var handleMouse: ((NSEvent) -> Bool)?

    init(content: NSView) {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        appearance = NSAppearance(named: .darkAqua)
        hasShadow = false
        hidesOnDeactivate = false
        becomesKeyOnlyIfNeeded = true
        isFloatingPanel = true
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary,
                              .stationary, .ignoresCycle]
        acceptsMouseMovedEvents = true
        animationBehavior = .none
        contentView = content
    }

    convenience init<Content: View>(_ view: Content) {
        let host = NSHostingView(rootView: view)
        host.sizingOptions = []
        self.init(content: host)
    }

    override func sendEvent(_ event: NSEvent) {
        if handleMouse?(event) != true { super.sendEvent(event) }
    }
}

/// Owns the two floating surfaces: the liquid orb and the briefing panel under it.
/// Nothing is on screen at rest; `present()` and `hide()` drive the liquid reveal.
@MainActor
final class Overlay {
    enum Anchor: String { case left, center, right }
    private static let orbSize: CGFloat = 120
    // Room for the status, a notice or the captions card (clicks pass through the empty part).
    private static let captionSize = CGSize(width: 460, height: 330)

    private let state: OrbState
    private let orb: FloatingPanel
    private let caption: FloatingPanel
    private let renderer: LiquidOrbRenderer?
    private let metal: MTKView?
    private var anchor = Anchor(rawValue: UserDefaults.standard.string(forKey: "anchor") ?? "") ?? .center
    private var screen: NSScreen?
    private var down: CGPoint?
    private var origin: CGPoint = .zero
    private var dragging = false
    private var fallbackHide: Task<Void, Never>?
    private let cardHost: NSHostingView<CardView>
    private let cardPanel: FloatingPanel
    private let relay = CardRelay()
    private var cardGeneration = 0

    var toggle: () -> Void = {}
    var menu: () -> NSMenu = { NSMenu() }
    var onCard: (CardAction) -> Void = { _ in }

    init(state: OrbState) {
        self.state = state
        let made = LiquidOrb.make(state: state)
        renderer = made.renderer
        metal = made.metal
        orb = FloatingPanel(content: made.view)
        caption = FloatingPanel(BriefingView(state: state))
        caption.ignoresMouseEvents = true
        let host = NSHostingView(rootView: CardView(state: state, relay: relay))
        host.sizingOptions = [.intrinsicContentSize]
        cardHost = host
        cardPanel = FloatingPanel(content: host)
        cardPanel.appearance = nil // Let regular glass and SF Pro follow the system appearance.
        orb.handleMouse = { [weak self] event in self?.mouse(event) ?? false }
        renderer?.onHidden = { [weak self] in self?.finishHiding() }
        relay.handle = { [weak self] in self?.onCard($0) }
        relay.resized = { [weak self] size in
            // The view may grow after the initial fitting pass, e.g. when the
            // reader supplies a diagram. Avoid changing the window mid-layout.
            Task { @MainActor [weak self] in
                guard let self, state.card != nil, !relay.lifting else { return }
                placeCard(size)
            }
        }
    }

    // MARK: The card, where macOS shows notifications (top right)

    var isCardLeaving: Bool { relay.lifting }

    /// The panel stays anchored. SwiftUI moves each glass surface independently
    /// so later readings resize the content without restarting the entrance.
    func showCard() {
        guard state.card != nil else { hideCard(); return }
        cardPanel.keyable = state.card?.awaitingKey == true
        cardGeneration &+= 1
        relay.lifting = false
        cardHost.layoutSubtreeIfNeeded()
        placeCard(cardHost.fittingSize)
    }

    private func placeCard(_ size: CGSize) {
        guard size.height > 4, let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let height = min(size.height, area.height)
        let frame = CGRect(x: area.maxX - size.width, y: area.maxY - height + CardView.margin - 12,
                           width: size.width, height: height).integral
        if cardPanel.frame != frame { cardPanel.setFrame(frame, display: true) }
        if !cardPanel.isVisible { cardPanel.orderFrontRegardless() }
    }

    /// Lift inside the fixed panel, clipped at the menu bar. Clearing the card
    /// tears down the pulse and countdown along with the secure field.
    func hideCard() {
        guard !relay.lifting else { return }
        cardPanel.keyable = false
        cardGeneration &+= 1
        let generation = cardGeneration
        guard cardPanel.isVisible else { state.card = nil; return }
        withAnimation(CardLift.animation(reduceMotion)) {
            relay.lifting = true
        } completion: { [weak self] in
            guard let self, generation == cardGeneration else { return }
            cardPanel.orderOut(nil)
            state.card = nil
            relay.lifting = false
        }
    }

    /// For `--demo-card`: the panel as it is on screen.
    var cardWindow: NSWindow { cardPanel }
    /// For `--demo-ui`: the status panel under the orb.
    var captionWindow: NSWindow { caption }

    func present() {
        fallbackHide?.cancel()
        let wasVisible = state.visible && orb.isVisible
        state.visible = true
        metal?.isPaused = false
        layout()
        orb.alphaValue = 1
        orb.orderFrontRegardless()
        guard !wasVisible || !caption.isVisible else { return }
        let target = captionFrame(below: orb.frame)
        caption.setFrame(target.offsetBy(dx: 0, dy: 10), display: true)
        caption.alphaValue = 0
        caption.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = reduceMotion ? 0.12 : 0.42
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.25, 1)
            caption.animator().setFrame(target, display: true)
            caption.animator().alphaValue = 1
        }
    }

    func hide() {
        guard state.visible else { return }
        state.visible = false
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.28
            context.timingFunction = CAMediaTimingFunction(name: .easeIn)
            caption.animator().alphaValue = 0
        }
        if renderer == nil {
            fallbackHide = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(450)) } catch { return }
                self?.finishHiding()
            }
        }
    }

    private func finishHiding() {
        guard !state.visible else { return }
        state.clearCaptions()
        orb.orderOut(nil)
        caption.orderOut(nil)
        metal?.isPaused = true
    }

    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    private var bounds: CGRect {
        (screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
    }

    func layout() {
        if !NSScreen.screens.contains(where: { $0 == screen }) { screen = NSScreen.main }
        if cardPanel.isVisible && !relay.lifting { placeCard(cardHost.fittingSize) }
        let area = bounds
        guard !area.isEmpty else { return }
        let size = Self.orbSize
        let x: CGFloat = switch anchor {
        case .left: area.minX + 16
        case .center: area.midX - size / 2
        case .right: area.maxX - size - 16
        }
        let rect = CGRect(x: x, y: area.maxY - size + 6, width: size, height: size).integral
        orb.setFrame(rect, display: true)
        if caption.isVisible { caption.setFrame(captionFrame(below: rect), display: true) }
    }

    private func captionFrame(below rect: CGRect) -> CGRect {
        let size = Self.captionSize
        let area = bounds
        let x = max(area.minX + 8, min(rect.midX - size.width / 2, area.maxX - size.width - 8))
        return CGRect(x: x, y: rect.minY - size.height + 14, width: size.width, height: size.height).integral
    }

    private func mouse(_ event: NSEvent) -> Bool {
        let point = NSEvent.mouseLocation
        switch event.type {
        case .rightMouseDown,
             .leftMouseDown where event.modifierFlags.contains(.control):
            if let view = orb.contentView { NSMenu.popUpContextMenu(menu(), with: event, for: view) }
        case .leftMouseDown:
            down = point
            origin = orb.frame.origin
        case .leftMouseDragged:
            guard let down else { return true }
            let dx = point.x - down.x, dy = point.y - down.y
            guard dragging || hypot(dx, dy) > 4 else { return true }
            dragging = true
            screen = NSScreen.screens.first { $0.frame.contains(point) } ?? screen
            orb.setFrameOrigin(CGPoint(x: origin.x + dx, y: origin.y + dy))
            caption.setFrame(captionFrame(below: orb.frame), display: true)
        case .leftMouseUp:
            guard down != nil else { return true }
            down = nil
            if dragging {
                dragging = false
                let ratio = (orb.frame.midX - bounds.minX) / max(1, bounds.width)
                anchor = ratio < 0.28 ? .left : ratio > 0.72 ? .right : .center
                UserDefaults.standard.set(anchor.rawValue, forKey: "anchor")
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.3
                    context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.25, 1)
                    layoutAnimated()
                }
            } else { toggle() }
        default: return false
        }
        return true
    }

    private func layoutAnimated() {
        let area = bounds
        let size = Self.orbSize
        let x: CGFloat = switch anchor {
        case .left: area.minX + 16
        case .center: area.midX - size / 2
        case .right: area.maxX - size - 16
        }
        let rect = CGRect(x: x, y: area.maxY - size + 6, width: size, height: size).integral
        orb.animator().setFrame(rect, display: true)
        caption.animator().setFrame(captionFrame(below: rect), display: true)
    }
}
