import AVFoundation
import InfinitaryKit

/// The phone's microphone and loudspeaker for a call with the first mate (docs/live-voice.md, "From a phone"), through
/// the phone's own voice processing, so the first mate's voice on the loudspeaker is not heard as the captain's.
@MainActor final class PhoneCallSound: PhoneCallAudio {
    private let engine = CallEngine()
    private var heard: Task<Void, Never>?
    private var watching: [NSObjectProtocol] = []
    /// When what has been queued so far has played out, on `ProcessInfo.systemUptime`'s clock.
    private var playedOutAt = 0.0

    func allowed() async -> Bool { await AVAudioApplication.requestRecordPermission() }

    func start(hear: @escaping @MainActor ([Float]) -> Void, lost: @escaping @MainActor () -> Void) async throws {
        stop()
        // One consumer, so the microphone's pieces reach the call in the order they were heard.
        let (pieces, feed) = AsyncStream.makeStream(of: [Float].self)
        do { try await engine.open { feed.yield($0) } } catch { feed.finish(); throw error }
        heard = Task { for await piece in pieces { if Task.isCancelled { return }; hear(piece) } }
        let centre = NotificationCenter.default
        watching = [
            // A phone call or another app took the sound.
            centre.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { note in
                guard note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
                MainActor.assumeIsolated { lost() }
            },
            centre.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { lost() }
            },
            // Headphones came or went: the engine stops itself and starts again at the new route's rate.
            centre.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [engine] _ in
                Task { @MainActor in if !(await engine.routeChanged()) { lost() } }
            },
        ]
    }

    func play(_ pcm: Data) {
        playedOutAt = max(playedOutAt, ProcessInfo.processInfo.systemUptime)
            + Double(pcm.count / 2) / Double(PhoneContract.callAudioOutRate)
        engine.play(pcm)
    }

    func cut() { playedOutAt = 0; engine.cut() }

    func stop() {
        for watch in watching { NotificationCenter.default.removeObserver(watch) }
        watching = []
        heard?.cancel(); heard = nil
        playedOutAt = 0
        engine.close()
    }

    var speaking: Bool { ProcessInfo.processInfo.systemUptime < playedOutAt }
    var level: Double { engine.level }
}

/// The audio engine behind `PhoneCallSound`. Opening the phone's sound takes a moment, so all of it runs on one queue
/// off the main thread, in the order it was asked; the lock holds only the drawn level.
private final class CallEngine: @unchecked Sendable {
    private let queue = DispatchQueue(label: "call sound") // i18n-exempt: a queue's name in crash reports, not shown
    private let lock = NSLock()
    private var loudness = 0.0
    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var hear: (@Sendable ([Float]) -> Void)?

    var level: Double { lock.withLock { loudness } }

    func open(_ hear: @escaping @Sendable ([Float]) -> Void) async throws {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            queue.async {
                do {
                    let session = AVAudioSession.sharedInstance()
                    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
                    try session.setActive(true)
                    self.hear = hear
                    try self.run()
                    done.resume()
                } catch {
                    self.shut()
                    done.resume(throwing: error)
                }
            }
        }
    }

    /// False when the sound did not come back on the new route.
    func routeChanged() async -> Bool {
        await withCheckedContinuation { done in
            queue.async {
                guard self.hear != nil else { done.resume(returning: true); return }
                self.halt()
                do { try self.run(); done.resume(returning: true) } catch { self.shut(); done.resume(returning: false) }
            }
        }
    }

    func play(_ pcm: Data) {
        queue.async {
            guard let player = self.player, let piece = Self.floats(pcm) else { return }
            player.scheduleBuffer(piece)
        }
    }

    func cut() { queue.async { guard let player = self.player else { return }; player.stop(); player.play() } }

    func close() { queue.async { self.shut() } }

    private static let voice = AVAudioFormat(standardFormatWithSampleRate: Double(PhoneContract.callAudioOutRate), channels: 1)!
    private static let microphone = AVAudioFormat(standardFormatWithSampleRate: Double(PhoneContract.callAudioInRate), channels: 1)!

    private func run() throws {
        let engine = AVAudioEngine(), player = AVAudioPlayerNode()
        // Both ends of the engine share the phone's echo canceller. Without it the call would hear itself, so a phone
        // that refuses it opens no call.
        try engine.inputNode.setVoiceProcessingEnabled(true)
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: Self.voice)
        player.installTap(onBus: 0, bufferSize: 1024, format: Self.voice) { [weak self] buffer, _ in
            guard let self, let samples = buffer.floatChannelData?[0] else { return }
            let level = PhoneSpeechGate.loudness(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
            self.lock.withLock { self.loudness = level }
        }
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard let hear, format.sampleRate > 0, let one = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1),
              let converter = AVAudioConverter(from: one, to: Self.microphone) else { throw PhoneError.unavailable }
        engine.inputNode.installTap(onBus: 0, bufferSize: AVAudioFrameCount(format.sampleRate / 10), format: format) { buffer, _ in
            if let samples = Self.sixteen(buffer, one: one, converter: converter) { hear(samples) }
        }
        engine.prepare()
        try engine.start()
        player.play()
        self.engine = engine; self.player = player
    }

    private func halt() {
        engine?.inputNode.removeTap(onBus: 0)
        player?.removeTap(onBus: 0)
        player?.stop(); engine?.stop()
        engine = nil; player = nil
        lock.withLock { loudness = 0 }
    }

    private func shut() {
        guard hear != nil || engine != nil else { return }
        halt(); hear = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// The first channel at 16 kHz: with voice processing on, some phones give the microphone more channels than one.
    private static func sixteen(_ buffer: AVAudioPCMBuffer, one: AVAudioFormat, converter: AVAudioConverter) -> [Float]? {
        guard let from = buffer.floatChannelData?[0], let mono = AVAudioPCMBuffer(pcmFormat: one, frameCapacity: buffer.frameLength),
              let to = mono.floatChannelData?[0] else { return nil }
        mono.frameLength = buffer.frameLength
        to.update(from: from, count: Int(buffer.frameLength))
        let room = AVAudioFrameCount(Double(buffer.frameLength) * microphone.sampleRate / one.sampleRate) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: microphone, frameCapacity: room) else { return nil }
        var given = false, problem: NSError?
        converter.convert(to: out, error: &problem) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true; status.pointee = .haveData
            return mono
        }
        guard problem == nil, let samples = out.floatChannelData?[0], out.frameLength > 0 else { return nil }
        return Array(UnsafeBufferPointer(start: samples, count: Int(out.frameLength)))
    }

    /// 16-bit little-endian speech as a buffer the player takes.
    private static func floats(_ pcm: Data) -> AVAudioPCMBuffer? {
        let count = pcm.count / 2
        guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: voice, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.floatChannelData?[0] else { return nil }
        buffer.frameLength = AVAudioFrameCount(count)
        pcm.withUnsafeBytes { bytes in
            for index in 0..<count {
                samples[index] = Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))) / 32_768
            }
        }
        return buffer
    }
}

#if targetEnvironment(simulator)
/// The isolated phone gate's sound: a simulator has no voice processing, and its microphone is the computer's own. The
/// captain speaks one steady tone, or, given a folder, the speech files put there (16 kHz 16-bit mono, `say-1.pcm` and
/// on), each once; the folder's `played` keeps how much speech the phone was given to play.
@MainActor final class PhoneCallStandInSound: PhoneCallAudio {
    private let folder: URL?
    private var speech: Task<Void, Never>?
    private var queue: [Float] = []
    private var next = 1
    private var played = 0
    private var playedOutAt = 0.0

    static var asked: PhoneCallStandInSound? {
        let environment = ProcessInfo.processInfo.environment
        guard environment["INFINITARY_ISOLATED_PHONE_TEST"] == "1", let speech = environment["INFINITARY_TEST_CALL_SPEECH"] else { return nil }
        return PhoneCallStandInSound(folder: speech == "tone" ? nil : URL(filePath: speech))
    }
    private init(folder: URL?) { self.folder = folder }

    func allowed() async -> Bool { ProcessInfo.processInfo.environment["INFINITARY_TEST_CALL_REFUSED"] != "1" }
    func start(hear: @escaping @MainActor ([Float]) -> Void, lost: @escaping @MainActor () -> Void) async throws {
        speech = Task {
            while !Task.isCancelled {
                hear(piece())
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }
    func play(_ pcm: Data) {
        playedOutAt = max(playedOutAt, ProcessInfo.processInfo.systemUptime) + Double(pcm.count / 2) / Double(PhoneContract.callAudioOutRate)
        played += pcm.count
        if let folder { try? Data("\(played)".utf8).write(to: folder.appending(path: "played")) }
    }
    func cut() { playedOutAt = 0 }
    func stop() { speech?.cancel(); speech = nil; queue = []; playedOutAt = 0 }
    var speaking: Bool { ProcessInfo.processInfo.systemUptime < playedOutAt }
    var level: Double { speaking ? 0.5 : 0 }

    private func piece() -> [Float] {
        let count = PhoneContract.callAudioInRate / 10
        guard let folder else { return (0..<count).map { 0.2 * sin(Float($0) * 2 * .pi * 220 / Float(PhoneContract.callAudioInRate)) } }
        if queue.isEmpty, let file = try? Data(contentsOf: folder.appending(path: "say-\(next).pcm")) {
            next += 1
            queue = file.withUnsafeBytes { bytes in
                (0..<file.count / 2).map { Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self))) / 32_768 }
            }
        }
        let said = Array(queue.prefix(count))
        queue.removeFirst(said.count)
        return said + [Float](repeating: 0, count: count - said.count)
    }
}
#endif
