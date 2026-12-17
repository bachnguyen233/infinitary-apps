import Foundation
import Observation

/// What the home says to the phone that started a call, unnumbered and never kept (`inf:call:live`,
/// `src/shared/liveVoice.ts`).
public enum PhoneCallLive: Sendable, Equatable {
    case connecting, live
    case ended(String?)
    /// A piece of the first mate's speech: 24 kHz 16-bit mono.
    case audio(Data)
    /// The captain talked over it: what is queued is dropped.
    case cut
    case heard(String), said(String)
    /// Requests the call started that have no result yet.
    case working(Int)

    /// The call it is about and what it says, or nil for a shape this phone does not know.
    public static func read(_ payload: PhoneJSON) -> (callID: String, live: PhoneCallLive)? {
        guard let id = payload["callId"].text, let kind = payload["kind"].text else { return nil }
        let live: PhoneCallLive? = switch kind {
        case "state":
            switch payload["state"].text {
            case "connecting": .connecting
            case "live": .live
            case "ended": .ended(payload["ended"].text)
            default: nil
            }
        case "audio": payload["pcm"].text.flatMap { Data(base64Encoded: $0) }.map { .audio($0) }
        case "cut": .cut
        case "words":
            payload["text"].text.flatMap { text in
                switch payload["who"].text {
                case "captain": .heard(text)
                case "first-mate": .said(text)
                default: nil
                }
            }
        case "working": payload["open"].numeric.map { .working(Int($0)) }
        default: nil
        }
        return live.map { (id, $0) }
    }
}

/// The home's answer to a call's start.
public struct PhoneCallStarted: Decodable, Sendable {
    public let started: Bool
    public let callId: String?
    public let reason: String?
    public init(started: Bool, callId: String? = nil, reason: String? = nil) {
        self.started = started; self.callId = callId; self.reason = reason
    }
}

/// The live voice model as it stands on the home; the phone reads only whether a call can open on it.
struct PhoneLiveVoice: Decodable, Sendable { let state: String }
struct PhoneCallsShown: Decodable, Sendable { let shown: Bool }

/// What a call asks of the home. `ReadOnlySession` answers it over the paired connection.
@MainActor public protocol PhoneCallLink: AnyObject {
    /// `none`, `ready` or `unavailable`: the live voice model picked on the home.
    func liveVoiceState() async throws -> String
    func startCall(card: String?) async throws -> PhoneCallStarted
    func sendSpeech(_ callID: String, _ pcm: Data) async throws
    func showOnCall(_ callID: String, card: String?) async throws
    func endCall(_ callID: String) async throws
}

/// The phone's microphone and loudspeaker for one call. `start` opens both with the phone's own voice processing, so
/// the first mate's voice never comes back as the captain's.
@MainActor public protocol PhoneCallAudio: AnyObject {
    /// Asks once for the microphone; false while the phone keeps it shut.
    func allowed() async -> Bool
    /// `hear` gets 16 kHz mono samples in order; `lost` runs when the phone takes the sound away, as a phone call does.
    func start(hear: @escaping @MainActor ([Float]) -> Void, lost: @escaping @MainActor () -> Void) async throws
    func play(_ pcm: Data)
    func cut()
    func stop()
    /// The first mate's speech is playing, its quiet moments included.
    var speaking: Bool { get }
    /// How loud the first mate is now, 0 to 1.
    var level: Double { get }
}

/// What of the microphone leaves the phone: pieces of the captain's speech while it is open, a second of silence after
/// it closes, then nothing. Nothing said while it is closed is in any piece. The same rule as the Mac's.
public struct PhoneSpeechGate {
    static let pieceSamples = PhoneContract.callAudioInRate / 10
    /// The provider ends a turn when it hears the captain stop, so words said just before Mute would otherwise wait
    /// unanswered until the microphone opens again.
    static let tailSamples = PhoneContract.callAudioInRate
    private(set) var open = true
    /// How loud the captain is now; 0 while the microphone is closed.
    private(set) var level = 0.0
    private var held: [Float] = []
    private var tail = 0

    mutating func set(open: Bool) {
        guard open != self.open else { return }
        self.open = open
        // Speech not sent yet when the captain mutes never leaves the phone.
        held = []; level = 0
        tail = open ? 0 : Self.tailSamples
    }

    /// The piece this stretch of the microphone completes, if any.
    mutating func hear(_ samples: [Float]) -> Data? {
        if open {
            level = Self.loudness(samples)
            held += samples
        } else {
            guard tail > 0 else { return nil }
            tail -= samples.count
            held += [Float](repeating: 0, count: samples.count)
        }
        guard held.count >= Self.pieceSamples else { return nil }
        defer { held = [] }
        return Self.pcm16(held)
    }

    /// Samples from -1 to 1 as 16-bit little-endian PCM.
    static func pcm16(_ samples: [Float]) -> Data {
        var data = Data(capacity: samples.count * 2)
        for sample in samples {
            let value = Int16((max(-1, min(1, sample)) * Float(Int16.max)).rounded())
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        return data
    }

    /// How loud one stretch of samples is, scaled into a lively 0 to 1 as the Mac's is.
    public static func loudness(_ samples: some Collection<Float>) -> Double {
        guard !samples.isEmpty else { return 0 }
        let sum = samples.reduce(0.0) { $0 + Double($1) * Double($1) }
        return min(1, (sum / Double(samples.count)).squareRoot() * 4)
    }
}

/// The words of a call as the lines above the message box show them: what the captain was heard to say and what the
/// first mate says back, until a recorded round takes their place. One exchange at a time, in memory alone.
public struct PhoneCallCaption: Equatable, Sendable {
    /// The captain's words; empty while only the first mate has spoken.
    public var you: String
    public var mate: String
}

struct PhoneCallCaptions {
    private(set) var shown: PhoneCallCaption?
    /// A spoken request became a round and nothing has been said back since. The provider writes the captain's words
    /// out on its own time, often after the request they became, so words heard now are that round's own.
    private var roundUnanswered = false
    /// A recorded round stands in the caption's place, and its reply line holds what comes back.
    private var roundShown = false

    /// A message opened a round in the conversation: spoken on the call, or typed beside it.
    mutating func round(spoken: Bool) { shown = nil; roundUnanswered = spoken; roundShown = true }
    /// No request is left working.
    mutating func answered() { roundUnanswered = false }
    mutating func heard(_ text: String) {
        guard !roundUnanswered else { return }
        shown = PhoneCallCaption(you: text.trimmingCharacters(in: .whitespacesAndNewlines), mate: "")
        roundShown = false
    }
    mutating func said(_ text: String) {
        if roundShown { roundUnanswered = false } else if shown != nil { shown!.mate += text }
        else { shown = PhoneCallCaption(you: "", mate: text) }
    }
}

/// The phone's side of a call with the first mate (docs/live-voice.md, "From a phone"): it starts and ends the call,
/// sends the microphone, plays the voice and names the card in front. The home holds the call itself, with the live
/// voice model picked there, so no sound goes anywhere but the home.
@MainActor @Observable public final class PhoneCall {
    public enum Stage: Sendable { case idle, connecting, live }
    /// Why a call is over without the captain ending it, or could not start, as the line under the message box says it.
    public enum Problem: Sendable, Equatable { case dropped, notStarted, unavailable, noModel, busy, microphone, left }

    /// `connecting` until the voice answers and the microphone is open.
    public private(set) var stage = Stage.idle
    /// When the call came on: the timer counts from here.
    public private(set) var liveAt: Date?
    public private(set) var problem: Problem?
    public private(set) var caption: PhoneCallCaption?
    public private(set) var muted = false
    public private(set) var working = false
    public var on: Bool { stage != .idle }

    /// Read by the drawn level on each frame, never observed.
    @ObservationIgnored public var captainLevel: Double { gate.level }
    @ObservationIgnored public var mateLevel: Double { current?.sound == true ? audio?.level ?? 0 : 0 }
    @ObservationIgnored public var speaking: Bool { current?.sound == true && audio?.speaking == true }

    /// The phone's sound, given by the app before a call starts.
    @ObservationIgnored public var audio: (any PhoneCallAudio)?
    @ObservationIgnored weak var link: (any PhoneCallLink)?

    /// One press of Call, from its start to its end. An answer that comes after the hang-up finds it over and opens
    /// nothing.
    private final class Attempt {
        var id: String?
        var over = false
        /// The phone's sound is open for it.
        var sound = false
        /// Speech that came before the loudspeaker was open.
        var early: [Data] = []
        var card: String?
        /// Pieces of speech sent that the home has not answered.
        var unanswered = 0
    }
    @ObservationIgnored private var current: Attempt?
    /// The attempt whose start is out: what the home pushes before it answers is about this one.
    @ObservationIgnored private var opening: Attempt?
    /// Settles once the newest start has its answer and the phone's sound has opened or closed for it. The home holds one
    /// call at a time and the phone one microphone, so a call started right after a hang-up waits for both, and the first
    /// call the home names after a start is that start's.
    @ObservationIgnored private var settled: Task<Void, Never>?
    @ObservationIgnored private var gate = PhoneSpeechGate()
    @ObservationIgnored private var captions = PhoneCallCaptions() { didSet { if caption != captions.shown { caption = captions.shown } } }

    /// Past two seconds of speech the home has not answered, new speech is dropped rather than heard late.
    static let unansweredPieces = 20

    public init() {}

    /// Calls the first mate on the card in front. It asks for the microphone only once the home can hold a call.
    public func start(card: String?) async {
        guard current == nil, let link, let audio else { return }
        let call = Attempt()
        call.card = card
        current = call
        gate = PhoneSpeechGate(); captions = PhoneCallCaptions()
        problem = nil; muted = false; working = false; liveAt = nil; stage = .connecting
        let before = settled
        let opened = Task {
            await before?.value
            await self.open(call, link: link, audio: audio)
            await self.openSound(call, audio: audio)
        }
        settled = opened
        await opened.value
    }

    private func open(_ call: Attempt, link: any PhoneCallLink, audio: any PhoneCallAudio) async {
        guard !call.over else { return }
        switch try? await link.liveVoiceState() {
        case "ready": break
        case "none": finish(call, .noModel); return
        case "unavailable": finish(call, .unavailable); return
        default: finish(call, .notStarted); return
        }
        guard !call.over else { return }
        guard await audio.allowed() else { finish(call, .microphone); return }
        guard !call.over else { return }
        opening = call
        let shown = call.card
        let answer = try? await link.startCall(card: shown)
        if opening === call { opening = nil }
        guard let answer, answer.started, let id = answer.callId else {
            finish(call, Self.refused(answer?.reason))
            return
        }
        if call.over {
            // Hung up before the home had named it.
            if call.id == nil { call.id = id; end(id) }
            return
        }
        call.id = id
        if call.card != shown { tellCard(call) }
    }

    private func openSound(_ call: Attempt, audio: any PhoneCallAudio) async {
        guard !call.over, call.id != nil else { return }
        do {
            try await audio.start { [weak self] samples in self?.hear(call, samples) }
                lost: { [weak self] in self?.lost(call) }
        } catch {
            if !call.over { endAndFinish(call, .notStarted) }
            return
        }
        // A hang-up while the sound was opening found nothing open to close.
        guard !call.over else { audio.stop(); return }
        call.sound = true
        for piece in call.early { audio.play(piece) }
        call.early = []
        stage = .live; liveAt = Date()
    }

    /// End: the microphone and the voice stop here and now, and the home closes the voice.
    public func hangUp() { if let current { endAndFinish(current, nil) } }

    /// The app leaves the screen: the call ends with it, and the line says so when the captain is back.
    public func left() { if let current { endAndFinish(current, .left) } }

    /// The connection to the home ended, and the home ended the call with it.
    func dropped() { if let current { finish(current, stage == .live ? .dropped : .notStarted) } }

    /// Mute, or open the microphone again. It may be pressed while the call connects.
    public func toggleMute() {
        guard on else { return }
        muted.toggle()
        gate.set(open: !muted)
    }

    /// The card in front changed, or none is.
    public func show(card: String?) {
        guard let current, current.card != card else { return }
        current.card = card
        // While the start is out, its answer sends the card that changed meanwhile.
        if opening !== current { tellCard(current) }
    }

    /// The last turn moved. A message that opened a round in the conversation takes the caption's place.
    func turned(from before: PhoneLastTurn?, to now: PhoneLastTurn?) {
        if on, let now, PhoneConversation.opened(after: before, now) { captions.round(spoken: now.spoken == true) }
    }

    public func dismissProblem() { if problem != nil { problem = nil } }

    func heard(_ callID: String, _ live: PhoneCallLive) {
        if let opening, opening.id == nil {
            guard live == .connecting else { return }
            opening.id = callID
            if opening.over { end(callID) }
            return
        }
        guard let call = current, call.id == callID else { return }
        switch live {
        case .connecting, .live: break
        case .ended(let reason): finish(call, Self.ended(reason, live: stage == .live))
        case .audio(let pcm): if call.sound { audio?.play(pcm) } else { call.early.append(pcm) }
        case .cut: call.early = []; if call.sound { audio?.cut() }
        case .heard(let text): captions.heard(text)
        case .said(let text): captions.said(text)
        case .working(let open):
            working = open > 0
            if open == 0 { captions.answered() }
        }
    }

    private func hear(_ call: Attempt, _ samples: [Float]) {
        guard !call.over, call.sound, let id = call.id, let piece = gate.hear(samples), call.unanswered < Self.unansweredPieces else { return }
        call.unanswered += 1
        Task { [link] in
            try? await link?.sendSpeech(id, piece)
            call.unanswered -= 1
        }
    }

    private func lost(_ call: Attempt) { if !call.over { endAndFinish(call, .dropped) } }

    private func tellCard(_ call: Attempt) {
        guard let id = call.id else { return }
        let card = call.card
        Task { [link] in try? await link?.showOnCall(id, card: card) }
    }

    private func end(_ id: String) { Task { [link] in try? await link?.endCall(id) } }

    private func endAndFinish(_ call: Attempt, _ problem: Problem?) {
        guard !call.over else { return }
        if let id = call.id { end(id) }
        finish(call, problem)
    }

    /// Ends the call on this phone, whoever ended it.
    private func finish(_ call: Attempt, _ problem: Problem?) {
        guard !call.over else { return }
        call.over = true; call.early = []
        if call.sound { call.sound = false; audio?.stop() }
        current = nil
        gate = PhoneSpeechGate(); captions = PhoneCallCaptions()
        stage = .idle; liveAt = nil; muted = false; working = false
        self.problem = problem
    }

    /// How long a call has run, as its timer reads: 0:07, 12:40, 1:02:09.
    public static func length(_ seconds: TimeInterval) -> String {
        let whole = max(0, Int(seconds))
        let (hours, minutes, rest) = (whole / 3600, whole / 60 % 60, whole % 60)
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, rest) : String(format: "%d:%02d", minutes, rest)
    }

    private static func refused(_ reason: String?) -> Problem? {
        switch reason {
        case "hung-up": nil
        case "no-model": .noModel
        case "unavailable": .unavailable
        case "busy": .busy
        default: .notStarted
        }
    }

    private static func ended(_ reason: String?, live: Bool) -> Problem? {
        let refused = refused(reason)
        return refused == .notStarted && live ? .dropped : refused
    }
}
