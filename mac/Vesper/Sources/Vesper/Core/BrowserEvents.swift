import AppKit
import CoreServices

/// Apple Events to one browser process, addressed by its pid. `tell application id` reaches any
/// copy of an app when several run (an automation or test Chrome beside yours) and can ask one
/// with no windows; these ask exactly the copy meant. The codes are Chromium's scripting
/// dictionary: window `cwin`, its `mode` and active tab `acTa` and index `acTI`, tab `CrTb`,
/// title `pnam`, address `URL `.
enum BrowserEvents {
    struct Window: Equatable, Sendable {
        var incognito: Bool
        var active: Int
        var urls: [String]
        var titles: [String]
    }

    struct Front: Equatable, Sendable {
        var incognito: Bool
        var url: String
        var title: String
    }

    enum Failure: Error { case app(Int) }

    /// The front window's active tab and whether that window is incognito. Blocks: call it off the
    /// main thread.
    nonisolated static func frontTab(pid: pid_t, timeout: Double = 2.5) -> Front? {
        let window = element("cwin", index: 1, of: .null())
        let tab = property("acTa", of: window)
        guard let mode = try? get(property("mode", of: window), pid: pid, timeout: timeout)?.stringValue,
              let url = try? get(property("URL ", of: tab), pid: pid, timeout: timeout)?.stringValue,
              let title = try? get(property("pnam", of: tab), pid: pid, timeout: timeout)?.stringValue else { return nil }
        return Front(incognito: mode != "normal", url: url, title: title)
    }

    /// Every window: its mode, its active tab's index, its tabs' addresses and titles. Nil when the
    /// browser doesn't answer (no permission yet, or busy). Blocks: call it off the main thread.
    nonisolated static func windows(pid: pid_t, timeout: Double = 4) -> [Window]? {
        let windows = every("cwin", of: .null())
        let tabs = every("CrTb", of: windows)
        guard let modes = try? get(property("mode", of: windows), pid: pid, timeout: timeout),
              let active = try? get(property("acTI", of: windows), pid: pid, timeout: timeout),
              let urls = try? get(property("URL ", of: tabs), pid: pid, timeout: timeout),
              let titles = try? get(property("pnam", of: tabs), pid: pid, timeout: timeout) else { return nil }
        let m = strings(modes), a = items(active).map { Int($0.int32Value) }
        let u = items(urls).map(strings), t = items(titles).map(strings)
        guard m.count == a.count, m.count == u.count, m.count == t.count else { return nil }
        return m.indices.map { Window(incognito: m[$0] != "normal", active: a[$0], urls: u[$0], titles: t[$0]) }
    }

    // MARK: Descriptors

    nonisolated static func code(_ text: String) -> OSType {
        text.utf8.prefix(4).reduce(0) { ($0 << 8) | OSType($1) }
    }

    nonisolated static func property(_ name: String, of container: NSAppleEventDescriptor) -> NSAppleEventDescriptor {
        specifier(want: "prop", form: OSType(formPropertyID), data: NSAppleEventDescriptor(typeCode: code(name)), from: container)
    }

    nonisolated static func element(_ kind: String, index: Int, of container: NSAppleEventDescriptor) -> NSAppleEventDescriptor {
        specifier(want: kind, form: OSType(formAbsolutePosition), data: NSAppleEventDescriptor(int32: Int32(index)), from: container)
    }

    nonisolated static func every(_ kind: String, of container: NSAppleEventDescriptor) -> NSAppleEventDescriptor {
        var all = OSType(kAEAll)
        let ordinal = NSAppleEventDescriptor(descriptorType: DescType(typeAbsoluteOrdinal), bytes: &all, length: MemoryLayout<OSType>.size)
            ?? NSAppleEventDescriptor.null()
        return specifier(want: kind, form: OSType(formAbsolutePosition), data: ordinal, from: container)
    }

    private nonisolated static func specifier(want: String, form: OSType, data: NSAppleEventDescriptor,
                                              from container: NSAppleEventDescriptor) -> NSAppleEventDescriptor {
        let spec = NSAppleEventDescriptor.record().coerce(toDescriptorType: DescType(typeObjectSpecifier)) ?? NSAppleEventDescriptor.record()
        spec.setDescriptor(NSAppleEventDescriptor(typeCode: code(want)), forKeyword: AEKeyword(keyAEDesiredClass))
        spec.setDescriptor(NSAppleEventDescriptor(enumCode: form), forKeyword: AEKeyword(keyAEKeyForm))
        spec.setDescriptor(data, forKeyword: AEKeyword(keyAEKeyData))
        spec.setDescriptor(container, forKeyword: AEKeyword(keyAEContainer))
        return spec
    }

    private nonisolated static func get(_ spec: NSAppleEventDescriptor, pid: pid_t, timeout: Double) throws -> NSAppleEventDescriptor? {
        let event = NSAppleEventDescriptor.appleEvent(withEventClass: AEEventClass(kAECoreSuite), eventID: AEEventID(kAEGetData),
                                                      targetDescriptor: NSAppleEventDescriptor(processIdentifier: pid),
                                                      returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        event.setParam(spec, forKeyword: AEKeyword(keyDirectObject))
        let reply = try event.sendEvent(options: [.waitForReply, .neverInteract], timeout: timeout)
        if let error = reply.paramDescriptor(forKeyword: AEKeyword(keyErrorNumber)), error.int32Value != 0 {
            throw Failure.app(Int(error.int32Value))
        }
        return reply.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))
    }

    /// A list's items, or the one value when the answer isn't a list.
    nonisolated static func items(_ descriptor: NSAppleEventDescriptor) -> [NSAppleEventDescriptor] {
        guard descriptor.descriptorType == DescType(typeAEList) else { return [descriptor] }
        return descriptor.numberOfItems > 0 ? (1...descriptor.numberOfItems).compactMap { descriptor.atIndex($0) } : []
    }

    nonisolated static func strings(_ descriptor: NSAppleEventDescriptor) -> [String] {
        items(descriptor).map { $0.stringValue ?? "" }
    }
}
