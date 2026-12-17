import AppKit
import ApplicationServices
import Carbon
import Foundation

/// Two quick taps of ⌥ Option alone (no other key in between) opens Vesper.
/// A lone Option types nothing, so this never leaks characters into other apps.
struct OptionDoubleTap {
    private var downAt: TimeInterval?
    private var lastTap: TimeInterval?

    /// `option`: Option is the only modifier held. `any`: some modifier is held.
    mutating func flags(option: Bool, any: Bool, at now: TimeInterval) -> Bool {
        if option {
            if downAt == nil { downAt = now }
            return false
        }
        if any { reset(); return false }
        guard let down = downAt else { return false }
        downAt = nil
        guard now - down < 0.35 else { lastTap = nil; return false }
        if let last = lastTap, now - last < 0.5 {
            lastTap = nil
            return true
        }
        lastTap = now
        return false
    }

    mutating func reset() {
        downAt = nil
        lastTap = nil
    }
}

/// M tapped twice on its own turns the mic off (or back on). On its own means no key in the
/// 0.6 s before the first M, and (checked by the caller) none in the 0.35 s after the second, so
/// "comment", "hmm" or "mm" while typing never count. Only key codes and times are looked at.
struct DoubleM {
    static let code: UInt16 = 46 // kVK_ANSI_M, wherever the layout puts the letter
    static let quietAfter = 0.35
    private var lastKey = -Double.infinity
    private var firstM: TimeInterval?

    /// True on the second M of a lone pair.
    mutating func key(code: UInt16, plain: Bool, repeated: Bool, at time: TimeInterval) -> Bool {
        defer { lastKey = time }
        guard code == Self.code, plain, !repeated else {
            firstM = nil
            return false
        }
        if let first = firstM, time - first <= 0.45 {
            firstM = nil
            return true
        }
        firstM = time - lastKey >= 0.6 ? time : nil
        return false
    }
}

struct DoubleEscape {
    private var first: TimeInterval?

    mutating func press(at now: TimeInterval) -> Bool {
        if let first, now - first <= 1 {
            self.first = nil
            return true
        }
        first = now
        return false
    }
}

struct FnHold {
    enum Event: Equatable { case press(TimeInterval), release(TimeInterval), cancel }
    private var downAt: TimeInterval?

    mutating func flags(code: UInt16, function: Bool, other: Bool, at time: TimeInterval) -> Event? {
        guard code == 63, !other else { return cancel() }
        if function {
            guard downAt == nil else { return nil }
            downAt = time
            return .press(time)
        }
        guard let down = downAt else { return nil }
        downAt = nil
        return time - down >= 0.25 ? .release(time) : .cancel
    }

    mutating func cancel() -> Event? {
        guard downAt != nil else { return nil }
        downAt = nil
        return .cancel
    }
}

@MainActor
final class HotKeys {
    private static let signature: OSType = 0x56535052 // VSPR
    private var summon: EventHotKeyRef?
    private var escape: EventHotKeyRef?
    private var handler: EventHandlerRef?
    private var held = Set<UInt32>()
    var onEscape: () -> Void = {}
    private var sequence = DoubleEscape()
    var toggle: () -> Void = {}
    var stop: () -> Void = {}
    var toggleMic: () -> Void = {}
    private var doubleM = DoubleM()
    private var micTap: Task<Void, Never>?
    private var tapMonitors: [Any] = []
    private var doubleTap = OptionDoubleTap()
    private var fn = FnHold()
    var onFn: (FnHold.Event) -> Void = { _ in }
    var fnEnabled = !UserDefaults.standard.bool(forKey: "disableFn") {
        didSet {
            UserDefaults.standard.set(!fnEnabled, forKey: "disableFn")
            if !fnEnabled, let event = fn.cancel() { onFn(event) }
        }
    }
    private var trustWait: Task<Void, Never>?

    /// Watching ⌥ outside Vesper needs Accessibility. macOS asks once; until it's
    /// allowed, ⌃⌥Space and "Vesper" still work.
    func installDoubleOption() {
        let prompt = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        if AXIsProcessTrustedWithOptions(prompt) { watchOption(); return }
        trustWait = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                if AXIsProcessTrusted() { self?.watchOption(); return }
            }
        }
    }

    private func watchOption() {
        guard tapMonitors.isEmpty else { return }
        Log.note("double ⌥ shortcut on")
        if let global = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged, .keyDown, .systemDefined], handler: { [weak self] event in
            MainActor.assumeIsolated { self?.observe(event) }
        }) { tapMonitors.append(global) }
        if let local = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown, .systemDefined], handler: { [weak self] event in
            MainActor.assumeIsolated { self?.observe(event) }
            return event
        }) { tapMonitors.append(local) }
    }

    private func observe(_ event: NSEvent) {
        // NX_SUBTYPE_AUX_CONTROL_BUTTONS includes the media row on Apple keyboards.
        if event.type == .systemDefined && event.subtype.rawValue != 8 { return }
        if event.type == .keyDown { typed(event) }
        guard event.type == .flagsChanged else {
            doubleTap.reset()
            if let event = fn.cancel() { onFn(event) }
            return
        }
        let held = event.modifierFlags.intersection([.command, .option, .control, .shift])
        let function = event.modifierFlags.contains(.function)
        if fnEnabled, let action = fn.flags(code: event.keyCode, function: function,
                                            other: !held.isEmpty, at: event.timestamp) { onFn(action) }
        if function || event.keyCode == 63 { doubleTap.reset(); return }
        if doubleTap.flags(option: held == .option, any: !held.isEmpty, at: event.timestamp) { toggle() }
    }

    private func typed(_ event: NSEvent) {
        micTap?.cancel() // a key right after "mm" means they were typing
        let plain = event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty
        guard doubleM.key(code: event.keyCode, plain: plain, repeated: event.isARepeat, at: event.timestamp) else { return }
        micTap = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(DoubleM.quietAfter)) } catch { return }
            self?.toggleMic()
        }
    }

    func install() -> Bool {
        var specs = [EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
                     EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased))]
        let code = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let context, let event else { return OSStatus(eventNotHandledErr) }
            var key = EventHotKeyID()
            let status = GetEventParameter(event, EventParamName(kEventParamDirectObject),
                                           EventParamType(typeEventHotKeyID), nil,
                                           MemoryLayout<EventHotKeyID>.size, nil, &key)
            guard status == noErr else { return status }
            let keys = Unmanaged<HotKeys>.fromOpaque(context).takeUnretainedValue()
            let pressed = GetEventKind(event) == UInt32(kEventHotKeyPressed)
            // The application event target is dispatched by AppKit's main event loop.
            return MainActor.assumeIsolated {
                guard key.signature == HotKeys.signature else { return OSStatus(eventNotHandledErr) }
                keys.receive(key.id, pressed: pressed)
                return noErr
            }
        }, specs.count, &specs, Unmanaged.passUnretained(self).toOpaque(), &handler)
        guard code == noErr else { return false }
        return RegisterEventHotKey(UInt32(kVK_Space), UInt32(controlKey | optionKey),
                                   EventHotKeyID(signature: Self.signature, id: 1),
                                   GetApplicationEventTarget(), 0, &summon) == noErr
    }

    func enableEscape(_ active: Bool) -> Bool {
        guard active != (escape != nil) else { return true }
        sequence = DoubleEscape()
        held.remove(2)
        if active {
            return RegisterEventHotKey(UInt32(kVK_Escape), 0, EventHotKeyID(signature: Self.signature, id: 2),
                                       GetApplicationEventTarget(), 0, &escape) == noErr
        }
        if let escape { UnregisterEventHotKey(escape) }
        escape = nil
        return true
    }

    private func receive(_ id: UInt32, pressed: Bool) {
        guard pressed else { held.remove(id); return }
        guard held.insert(id).inserted else { return }
        if let event = fn.cancel() { onFn(event) }
        if id == 1 { toggle() }
        if id == 2, escape != nil { onEscape() }
        if id == 2, escape != nil, sequence.press(at: ProcessInfo.processInfo.systemUptime) { stop() }
    }

    func uninstall() {
        trustWait?.cancel()
        for monitor in tapMonitors { NSEvent.removeMonitor(monitor) }
        tapMonitors.removeAll()
        _ = enableEscape(false)
        if let summon { UnregisterEventHotKey(summon) }
        if let handler { RemoveEventHandler(handler) }
        summon = nil
        handler = nil
    }
}
