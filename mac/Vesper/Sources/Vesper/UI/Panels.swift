import AppKit
import MetalKit
import SwiftUI

@MainActor
final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { false }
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
    private static let captionSize = CGSize(width: 440, height: 150)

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

    var toggle: () -> Void = {}
    var menu: () -> NSMenu = { NSMenu() }

    init(state: OrbState) {
        self.state = state
        let made = LiquidOrb.make(state: state)
        renderer = made.renderer
        metal = made.metal
        orb = FloatingPanel(content: made.view)
        caption = FloatingPanel(BriefingView(state: state))
        caption.ignoresMouseEvents = true
        orb.handleMouse = { [weak self] event in self?.mouse(event) ?? false }
        renderer?.onHidden = { [weak self] in self?.finishHiding() }
    }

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
