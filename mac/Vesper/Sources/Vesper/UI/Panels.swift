import AppKit
import SwiftUI

private final class FirstClickView<Content: View>: NSHostingView<Content> {
    var hover: ((Bool) -> Void)?
    private var tracking: NSTrackingArea?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard hover != nil, tracking == nil else { return }
        let region = NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseEnteredAndExited],
                                    owner: self)
        addTrackingArea(region)
        tracking = region
    }

    override func mouseEntered(with event: NSEvent) {
        if event.trackingArea === tracking { hover?(true) }
        else { super.mouseEntered(with: event) }
    }

    override func mouseExited(with event: NSEvent) {
        if event.trackingArea === tracking { hover?(false) }
        else { super.mouseExited(with: event) }
    }
}

@MainActor
final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    var handleMouse: ((NSEvent) -> Bool)?

    init<Content: View>(_ view: Content, hover: ((Bool) -> Void)? = nil) {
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
        let host = FirstClickView(rootView: view)
        host.sizingOptions = []
        host.hover = hover
        contentView = host
    }

    override func sendEvent(_ event: NSEvent) {
        if handleMouse?(event) != true { super.sendEvent(event) }
    }

    func place(_ rect: CGRect, animated: Bool = false, slide: Bool = false, opacity: CGFloat = 1) {
        let target = rect.integral
        let animate = animated && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        if !isVisible {
            alphaValue = animate ? 0 : opacity
            setFrame(animate && slide ? target.offsetBy(dx: 48, dy: 0) : target, display: true)
            orderFrontRegardless()
        }
        guard animate else {
            setFrame(target, display: true)
            alphaValue = opacity
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.24
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            animator().setFrame(target, display: true)
            animator().alphaValue = opacity
        }
    }
}

@MainActor
final class Overlay {
    enum Anchor: String { case left, center, right }
    private let state: OrbState
    private let orb: FloatingPanel
    private let caption: FloatingPanel
    private let stack = CardStack()
    private var anchor = Anchor(rawValue: UserDefaults.standard.string(forKey: "anchor") ?? "") ?? .center
    private var screen: NSScreen?
    private var down: CGPoint?
    private var origin: CGPoint = .zero
    private var dragging = false

    var toggle: () -> Void = {}
    var menu: () -> NSMenu = { NSMenu() }
    var focus: (Card) -> Void = { _ in }
    var dismiss: (String) -> Void = { _ in }

    init(state: OrbState) {
        self.state = state
        orb = FloatingPanel(OrbView(state: state))
        caption = FloatingPanel(ReadoutView(state: state))
        caption.ignoresMouseEvents = true
        orb.handleMouse = { [weak self] event in self?.mouse(event) ?? false }
        stack.focus = { [weak self] card in self?.focus(card) }
        stack.dismiss = { [weak self] id in self?.dismiss(id) }
    }

    func show(_ card: Card, expanded: Bool = false) { stack.show(card, expanded: expanded) }
    func update(_ session: Session) { stack.update(session) }
    func remove(_ id: String) { stack.remove(id) }

    private var bounds: CGRect {
        (screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
    }

    func relayout(animated: Bool = false) {
        if !NSScreen.screens.contains(where: { $0 == screen }) { screen = NSScreen.main }
        let area = bounds
        guard !area.isEmpty else { return }
        let width: CGFloat = 98
        let x: CGFloat = switch anchor {
        case .left: area.minX + 8
        case .center: area.midX - width / 2
        case .right: area.maxX - width - 8
        }
        let rect = CGRect(x: x, y: area.maxY - 97, width: width, height: 90)
        orb.place(rect, animated: animated)
        readout(at: rect, animated: animated)
        let captionHeight: CGFloat = caption.isVisible ? 94 : 0
        let reserve: CGFloat = anchor == .right || area.width < 1100 ? 104 + captionHeight : 12
        stack.layout(in: CGRect(x: area.minX + 12, y: area.minY + 12,
                                width: area.width - 24, height: area.height - reserve - 12))
    }

    func refreshReadout() {
        let wasVisible = caption.isVisible
        readout(at: orb.frame, animated: !wasVisible)
        if wasVisible != caption.isVisible && !dragging { relayout() }
    }

    private func readout(at rect: CGRect, animated: Bool) {
        guard !state.readout.isEmpty || !state.hint.isEmpty else {
            caption.orderOut(nil)
            return
        }
        let width = min(386, bounds.width)
        let x = max(bounds.minX, min(rect.midX - width / 2, bounds.maxX - width))
        caption.place(CGRect(x: x, y: rect.minY - 92, width: width, height: 90), animated: animated)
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
            readout(at: orb.frame, animated: false)
        case .leftMouseUp:
            guard down != nil else { return true }
            down = nil
            if dragging {
                dragging = false
                let ratio = (orb.frame.midX - bounds.minX) / max(1, bounds.width)
                anchor = ratio < 0.28 ? .left : ratio > 0.72 ? .right : .center
                UserDefaults.standard.set(anchor.rawValue, forKey: "anchor")
                relayout(animated: true)
            } else { toggle() }
        default: return false
        }
        return true
    }
}
