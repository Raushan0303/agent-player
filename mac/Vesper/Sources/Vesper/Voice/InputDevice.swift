import CoreAudio
import AudioToolbox

struct InputDevice: Equatable {
    let id: AudioDeviceID
    let transport: UInt32
    let hasInput: Bool

    /// CoreAudio's UID, which is AVCaptureDevice's uniqueID.
    var uid: String? {
        var address = Self.property(kAudioDevicePropertyDeviceUID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr, let value else { return nil }
        return value.takeRetainedValue() as String
    }

    static func pick(_ devices: [Self], defaultID: AudioDeviceID) -> Self? {
        let inputs = devices.filter(\.hasInput)
        return inputs.first { $0.transport == kAudioDeviceTransportTypeBuiltIn }
            ?? inputs.first { $0.id == defaultID }
    }

    static func preferred() throws -> Self {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = property(kAudioHardwarePropertyDevices)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else {
            throw VoiceIssue.device
        }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        let status = ids.withUnsafeMutableBytes {
            AudioObjectGetPropertyData(system, &address, 0, nil, &size, $0.baseAddress!)
        }
        guard status == noErr else { throw VoiceIssue.device }
        let devices = ids.compactMap { id -> Self? in
            guard read(id, kAudioDevicePropertyDeviceIsAlive) == 1,
                  let transport = read(id, kAudioDevicePropertyTransportType) else { return nil }
            var input = property(kAudioDevicePropertyStreams)
            input.mScope = kAudioObjectPropertyScopeInput
            var bytes: UInt32 = 0
            let hasInput = AudioObjectGetPropertyDataSize(id, &input, 0, nil, &bytes) == noErr && bytes > 0
            return Self(id: id, transport: transport, hasInput: hasInput)
        }
        let defaultID = read(system, kAudioHardwarePropertyDefaultInputDevice) ?? kAudioObjectUnknown
        guard let device = pick(devices, defaultID: defaultID) else { throw VoiceIssue.device }
        return device
    }

    private static func property(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    private static func read(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
        var address = property(selector)
        var value: UInt32 = 0
        var size = UInt32(MemoryLayout.size(ofValue: value))
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr else { return nil }
        return value
    }

    func bind(to unit: AudioUnit) throws {
        var device = id
        let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global,
                                          0, &device, UInt32(MemoryLayout.size(ofValue: device)))
        guard status == noErr, matches(unit) else { throw VoiceIssue.device }
    }

    func matches(_ unit: AudioUnit) -> Bool {
        var current: AudioDeviceID = 0
        var size = UInt32(MemoryLayout.size(ofValue: current))
        return AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global,
                                    0, &current, &size) == noErr && current == id
    }
}
