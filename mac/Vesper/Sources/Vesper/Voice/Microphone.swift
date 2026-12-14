import AVFoundation
import Foundation
import Synchronization

struct AudioFrame: Sendable {
    let data: Data
    let time: TimeInterval
    let rms: Float

    var duration: Double { Double(data.count) / 32_000 }

    static func format() -> AVAudioFormat {
        AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                      channels: 1, interleaved: false)!
    }

    func buffer() -> AVAudioPCMBuffer? {
        let count = AVAudioFrameCount(data.count / 2)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: Self.format(), frameCapacity: count),
              let samples = buffer.int16ChannelData?[0] else { return nil }
        buffer.frameLength = count
        data.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: data.count))
        return buffer
    }
}

// A converter belongs to one serial tap. Only owned PCM bytes cross to the main actor.
final class Resampler: @unchecked Sendable {
    let converter: AVAudioConverter
    let format = AudioFrame.format()
    private var nextInput: AVAudioPCMBuffer?
    private let boundary = Atomic<UInt64>(0)
    private var appliedBoundary: UInt64 = 0

    func beginTurn(at time: TimeInterval) {
        boundary.store(time.bitPattern, ordering: .releasing)
    }

    init(_ input: AVAudioFormat) throws {
        guard input.sampleRate > 0, input.channelCount > 0,
              let converter = AVAudioConverter(from: input, to: format) else { throw VoiceIssue.device }
        self.converter = converter
    }

    func convert(_ input: AVAudioPCMBuffer, time: TimeInterval) -> AudioFrame? {
        // Drop filter history from the local wake stream on the tap's own thread.
        let start = boundary.load(ordering: .acquiring)
        if start != appliedBoundary, time >= TimeInterval(bitPattern: start) {
            converter.reset()
            appliedBoundary = start
        }
        let capacity = ceil(Double(input.frameLength) * format.sampleRate / input.format.sampleRate)
        guard capacity > 0, let output = AVAudioPCMBuffer(pcmFormat: format,
            frameCapacity: AVAudioFrameCount(capacity) + 64) else { return nil }
        // convert() pulls synchronously and can request more than one buffer.
        nextInput = input
        defer { nextInput = nil }
        let status = converter.convert(to: output, error: nil) { [self] _, out in
            let value = nextInput
            nextInput = nil
            out.pointee = value == nil ? .noDataNow : .haveData
            return value
        }
        guard status != .error, output.frameLength > 0, let samples = output.int16ChannelData?[0] else { return nil }
        let count = Int(output.frameLength)
        var energy: Float = 0
        for index in 0..<count {
            let value = Float(samples[index]) / 32768
            energy += value * value
        }
        return AudioFrame(data: Data(bytes: samples, count: count * 2), time: time,
                          rms: sqrt(energy / Float(count)))
    }
}

/// Capture callbacks arrive on a private queue; only owned PCM bytes cross to the main actor.
final class CaptureReceiver: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let sink: AsyncStream<AudioFrame>.Continuation
    /// Vesper's own voice comes out here, before Silero, barge-in or Deepgram hear the mic.
    let echo = EchoStage()

    init(_ sink: AsyncStream<AudioFrame>.Continuation) { self.sink = sink }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        guard let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }
        let length = CMBlockBufferGetDataLength(block)
        guard length >= 2 else { return }
        var data = Data(count: length)
        let copied = data.withUnsafeMutableBytes {
            CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: $0.baseAddress!)
        }
        guard copied == kCMBlockBufferNoErr else { return }
        var energy: Float = 0
        data.withUnsafeBytes { raw in
            for sample in raw.bindMemory(to: Int16.self) {
                let value = Float(sample) / 32768
                energy += value * value
            }
        }
        let count = Float(length / 2)
        let duration = Double(length) / 32_000
        // Capture timestamps are host time, like AVAudioEngine's; anything odd falls back to now.
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        let stamp = CMSampleBufferGetPresentationTimeStamp(sampleBuffer).seconds
        let time = stamp.isFinite && abs(now - stamp) < 2 ? stamp : now - duration
        let heard = AudioFrame(data: data, time: time, rms: sqrt(energy / count))
        let frame: AudioFrame
        if let echo {
            guard let cleaned = echo.process(heard) else { return } // waiting for the speaker's reference
            frame = cleaned
        } else {
            frame = heard
        }
        // Heard here, on the capture queue: a busy main thread can't delay a barge-in. Silero
        // goes first, so the barge-in detector can ask it about this same moment.
        VoiceActivity.shared.hear(frame)
        BargeIn.shared.hear(frame)
        sink.yield(frame)
    }
}

/// The microphone, input only. AVAudioEngine tied the mic to the default output: with Bluetooth
/// earbuds as the output, every start renegotiated them and stopped the engine every 0.6 s.
/// AVCaptureSession records the built-in mic alone, already as 16 kHz mono Int16.
@MainActor
final class Microphone {
    /// The mic mode the user picked for Vesper in Control Center (Voice Isolation drops the room).
    nonisolated static var modeName: String {
        switch AVCaptureDevice.activeMicrophoneMode {
        case .voiceIsolation: "Voice Isolation"
        case .wideSpectrum: "Wide Spectrum"
        default: "Standard"
        }
    }

    private var session: AVCaptureSession?
    private var receiver: CaptureReceiver?
    private var reader: Task<Void, Never>?
    private var errorObserver: NSObjectProtocol?
    private var restarts: [TimeInterval] = []
    private var delayedRestart: Task<Void, Never>?
    private let queue = DispatchQueue(label: "in.vesper.mic")
    var onNotice: (String) -> Void = { _ in }
    var onFailure: () -> Void = {}
    var running: Bool { session?.isRunning == true }

    func beginTurn() -> TimeInterval {
        AVAudioTime.seconds(forHostTime: mach_absolute_time())
    }

    static func authorize() async throws {
        let allowed = await AVCaptureDevice.requestAccess(for: .audio)
        guard allowed else { throw VoiceIssue.microphone }
    }

    func start(deliver: @escaping @MainActor (AudioFrame) -> Void) throws {
        guard !running else { return }
        stop()
        let device = try InputDevice.preferred()
        guard let uid = device.uid, let capture = AVCaptureDevice(uniqueID: uid) else { throw VoiceIssue.device }
        Log.note("mic start device=\(device.id) builtIn=\(device.transport == kAudioDeviceTransportTypeBuiltIn) mode=\(Self.modeName) echoCancel=\(EchoStage.enabled ? "AEC3" : "off")")
        if device.transport != kAudioDeviceTransportTypeBuiltIn,
           !UserDefaults.standard.bool(forKey: "defaultMicHintShown") {
            UserDefaults.standard.set(true, forKey: "defaultMicHintShown")
            onNotice("No built-in microphone found. Using the default input may affect Bluetooth music.")
        }
        let session = AVCaptureSession()
        guard let input = try? AVCaptureDeviceInput(device: capture), session.canAddInput(input) else { throw VoiceIssue.device }
        session.addInput(input)
        let output = AVCaptureAudioDataOutput()
        output.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false
        ]
        let (stream, sink) = AsyncStream<AudioFrame>.makeStream(bufferingPolicy: .bufferingNewest(400)) // 10 ms frames: 4 s
        let receiver = CaptureReceiver(sink)
        output.setSampleBufferDelegate(receiver, queue: queue)
        guard session.canAddOutput(output) else { throw VoiceIssue.device }
        session.addOutput(output)
        session.startRunning()
        guard session.isRunning else { throw VoiceIssue.device }
        self.session = session
        self.receiver = receiver
        errorObserver = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil
        ) { @Sendable [weak self] _ in
            Task { @MainActor in self?.recover(deliver: deliver) }
        }
        let began = ProcessInfo.processInfo.systemUptime
        reader = Task {
            var first = true
            for await frame in stream {
                if Task.isCancelled { return }
                if first {
                    first = false
                    Log.note("mic: audio flowing after \(Int((ProcessInfo.processInfo.systemUptime - began) * 1000)) ms, \(frame.data.count / 2) samples a frame")
                }
                deliver(frame)
            }
        }
    }

    /// A capture error restarts the mic, but never in a tight loop.
    private func recover(deliver: @escaping @MainActor (AudioFrame) -> Void) {
        Log.note("mic: capture error, restarting")
        let now = ProcessInfo.processInfo.systemUptime
        restarts = restarts.filter { now - $0 < 6 } + [now]
        stop()
        let wait: Double = restarts.count >= 4 ? 3 : 0.2
        delayedRestart = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: .seconds(wait)) } catch { return }
            guard let self, session == nil else { return }
            do { try start(deliver: deliver) } catch { onFailure() }
        }
    }

    func stop() {
        if session != nil {
            let echo = receiver?.echo.map { " (AEC3: \($0.stats))" } ?? ""
            Log.note("mic stop" + echo)
        }
        delayedRestart?.cancel()
        delayedRestart = nil
        if let errorObserver { NotificationCenter.default.removeObserver(errorObserver) }
        errorObserver = nil
        reader?.cancel()
        reader = nil
        session?.stopRunning()
        session = nil
        receiver = nil
    }
}
