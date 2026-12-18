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

/// The orb and its captions have their own lifetime. Background tasks share
/// one fixed corner panel that can remain visible while the orb is asleep.
@MainActor
final class Overlay: NSObject {
    enum Anchor: String { case left, center, right }
    private static let orbSize: CGFloat = 120
    // Room for the status, a notice or the captions card (clicks pass through the empty part).
    private static let captionSize = CGSize(width: 460, height: 330)

    private let state: OrbState
    private let orb: FloatingPanel
    private let caption: FloatingPanel
    private let renderer: CoreOrbRenderer?
    private let metal: MTKView?
    private var anchor = Anchor(rawValue: UserDefaults.standard.string(forKey: "anchor") ?? "") ?? .center
    private var screen: NSScreen?
    private var down: CGPoint?
    private var origin: CGPoint = .zero
    private var dragging = false
    private var fallbackHide: Task<Void, Never>?
    private let work: BackgroundWork
    private let cardPanel: FloatingPanel
    private let relay = CardRelay()
    private var regions: [String: CGRect] = [:]
    private var monitors: [Any] = []
    private var orderOut: Task<Void, Never>?
    private var asleep = false
    private var locked = false
    private var outsideID: String?
    var onOpen: (String) -> Void = { _ in }
    var onClose: () -> Void = {}
    var onStage: (StageAction) -> Void = { _ in }
    var onStop: () -> Void = {}

    var toggle: () -> Void = {}
    var menu: () -> NSMenu = { NSMenu() }
    var onCard: (CardAction) -> Void = { _ in }

    init(state: OrbState, work: BackgroundWork = BackgroundWork()) {
        self.work = work
        self.state = state
        let made = CoreOrb.make(state: state)
        renderer = made.renderer
        metal = made.metal
        orb = FloatingPanel(content: made.view)
        caption = FloatingPanel(BriefingView(state: state))
        caption.ignoresMouseEvents = true
        cardPanel = FloatingPanel(WorkLayer(state: state, work: work, relay: relay))
        super.init()
        cardPanel.appearance = nil
        cardPanel.ignoresMouseEvents = true
        orb.handleMouse = { [weak self] event in self?.mouse(event) ?? false }
        renderer?.onHidden = { [weak self] in self?.finishHiding() }
        relay.handle = { [weak self] in self?.onCard($0) }
        relay.open = { [weak self] in self?.onOpen($0) }
        relay.close = { [weak self] in self?.onClose() }
        relay.fold = { [weak work] in work?.fold($0) }
        relay.dismiss = { [weak work] in work?.dismiss($0) }
        relay.stop = { [weak self] in self?.onStop() }
        relay.decide = { [weak self] in self?.onStage($0) }
        relay.hitRegion = { [weak self] id, frame in
            guard let self else { return }
            regions[id] = frame
            updatePointer()
        }
        work.changed = { [weak self] in self?.refreshWork() }
        let center = NSWorkspace.shared.notificationCenter
        center.addObserver(self, selector: #selector(displayChanged), name: NSWorkspace.screensDidSleepNotification, object: nil)
        center.addObserver(self, selector: #selector(displayChanged), name: NSWorkspace.screensDidWakeNotification, object: nil)
        for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            DistributedNotificationCenter.default().addObserver(self, selector: #selector(lockChanged),
                                                                 name: Notification.Name(name), object: nil)
        }
    }

    @objc private func displayChanged(_ notification: Notification) {
        asleep = notification.name == NSWorkspace.screensDidSleepNotification
        relay.paused = locked || asleep
    }

    @objc private func lockChanged(_ notification: Notification) {
        locked = notification.name.rawValue == "com.apple.screenIsLocked"
        relay.paused = locked || asleep
    }

    // MARK: The fixed, nonactivating corner

    func showCard() { work.present(state.card) }

    func hideCard() {
        state.card = nil
        work.present(nil)
    }

    private func refreshWork() {
        orderOut?.cancel()
        if work.items.isEmpty && state.card == nil {
            guard cardPanel.isVisible else { return }
            cardPanel.ignoresMouseEvents = true
            orderOut = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(420)) } catch { return }
                guard let self else { return }
                cardPanel.orderOut(nil)
                for monitor in monitors { NSEvent.removeMonitor(monitor) }
                monitors.removeAll()
                regions.removeAll()
            }
            return
        }
        if !cardPanel.isVisible {
            placeWork()
            watchPointer()
            cardPanel.orderFrontRegardless()
        }
        updatePointer()
    }

    private func placeWork() {
        guard let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let width = WorkPose.panelWidth + 48
        let frame = CGRect(x: area.maxX - width, y: area.minY, width: width, height: area.height).integral
        if cardPanel.frame != frame { cardPanel.setFrame(frame, display: true) }
    }

    /// Hit testing an NSView alone cannot pass a click to a different app.
    /// Track the actual clipped surfaces in window coordinates and opt the
    /// entire panel out of WindowServer hit testing between them.
    private var pointer: CGPoint {
        let p = cardPanel.convertPoint(fromScreen: NSEvent.mouseLocation)
        return CGPoint(x: p.x, y: cardPanel.frame.height - p.y)
    }

    private func contains(_ point: CGPoint, in frame: CGRect) -> Bool {
        let radius = min(WorkPose.cornerRadius, frame.height / 2)
        return CGPath(roundedRect: frame, cornerWidth: radius, cornerHeight: radius, transform: nil).contains(point)
    }

    private func updatePointer() {
        let p = pointer
        let inside = (!work.items.isEmpty || state.card != nil) && regions.contains { id, frame in
            !id.hasPrefix("field:") && frame.contains(p) && contains(p, in: frame)
        }
        if cardPanel.ignoresMouseEvents == inside { cardPanel.ignoresMouseEvents = !inside }
        if cardPanel.keyable && !regions.keys.contains(where: { $0.hasPrefix("field:") }) { endEditing() }
    }

    private func endEditing() {
        cardPanel.keyable = false
        if cardPanel.isKeyWindow { cardPanel.resignKey() }
    }

    private func watchPointer() {
        let mask: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]
        if let global = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.track(event) }
        }) { monitors.append(global) }
        let localMask = mask.union([.leftMouseUp, .rightMouseUp, .otherMouseUp])
        if let local = NSEvent.addLocalMonitorForEvents(matching: localMask, handler: { [weak self] event in
            MainActor.assumeIsolated { self?.track(event) }
            return event
        }) { monitors.append(local) }
    }

    private func track(_ event: NSEvent) {
        switch event.type {
        case .keyDown:
            if event.keyCode == 53 && work.openID != nil { onClose() }
        case .mouseMoved:
            updatePointer()
        case .leftMouseUp, .rightMouseUp, .otherMouseUp:
            guard let id = outsideID else { return }
            outsideID = nil
            Task { @MainActor [weak self] in
                guard let self, work.openID == id else { return }
                onClose()
            }
        default:
            let p = pointer
            // A different chip handles the switch on mouse-up. Closing on
            // mouse-down would move the button before SwiftUI sees its click.
            outsideID = nil
            if let id = work.openID {
                if event.window !== cardPanel { onClose() }
                else if let frame = regions[id], !contains(p, in: frame) { outsideID = id }
            }
            if event.window === cardPanel && event.type == .leftMouseDown &&
                regions.contains(where: { $0.key.hasPrefix("field:") && $0.value.contains(p) }) {
                cardPanel.keyable = true
                cardPanel.makeKey()
            } else { endEditing() }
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
        if cardPanel.isVisible { placeWork() }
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
