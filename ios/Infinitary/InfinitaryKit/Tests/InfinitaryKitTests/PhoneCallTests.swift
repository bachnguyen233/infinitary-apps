import Foundation
import Testing
@testable import InfinitaryKit

/// A call from the phone (docs/live-voice.md, "From a phone"): the captain's "it should feel like a phone call with the
/// first mate", and the plan's rule that the microphone is open only while a call is on.
@MainActor @Suite struct PhoneCallTests {
    /// The home's side, answering when a test says so, and what it was asked.
    final class Home: PhoneCallLink {
        enum Owed { case voice(CheckedContinuation<String, Error>), start(CheckedContinuation<PhoneCallStarted, Error>) }
        var owed: [Owed] = []
        var started: [String] = []
        var spoke: [Data] = []
        var cards: [String?] = []
        var ended: [String] = []
        var startCards: [String?] = []

        func liveVoiceState() async throws -> String { try await withCheckedThrowingContinuation { owed.append(.voice($0)) } }
        func startCall(card: String?) async throws -> PhoneCallStarted {
            startCards.append(card); started.append("call-\(started.count + 1)")
            return try await withCheckedThrowingContinuation { owed.append(.start($0)) }
        }
        func sendSpeech(_ callID: String, _ pcm: Data) async throws { spoke.append(pcm) }
        func showOnCall(_ callID: String, card: String?) async throws { cards.append(card) }
        func endCall(_ callID: String) async throws { ended.append(callID) }
    }

    /// The phone's sound: `start` and the microphone's question settle when a test says so.
    final class Sound: PhoneCallAudio {
        var asked: [CheckedContinuation<Bool, Never>] = []
        var opening: [CheckedContinuation<Void, Error>] = []
        var open = false
        var hear: (@MainActor ([Float]) -> Void)?
        var lost: (@MainActor () -> Void)?
        var played: [Data] = []
        var cuts = 0
        var speaking: Bool { false }
        var level: Double { 0 }
        func allowed() async -> Bool { await withCheckedContinuation { asked.append($0) } }
        func start(hear: @escaping @MainActor ([Float]) -> Void, lost: @escaping @MainActor () -> Void) async throws {
            try await withCheckedThrowingContinuation { opening.append($0) }
            open = true; self.hear = hear; self.lost = lost
        }
        func play(_ pcm: Data) { played.append(pcm) }
        func cut() { cuts += 1 }
        func stop() { open = false }
    }

    @MainActor final class Bench {
        let call = PhoneCall(), home = Home(), sound = Sound()
        init() { call.link = home; call.audio = sound }

        /// A call that is connecting always waits on an answer owed here. One pressed while another was closing first
        /// waits for that one off the main actor, so a count of yields alone can end before it has asked.
        func settle() async {
            for _ in 0..<12 { await Task.yield() }
            var turns = 0
            while call.stage == .connecting, !owes {
                await Task.yield()
                turns += 1
                if turns == 1_000_000 { Issue.record("the call connects and asks for nothing"); return }
            }
        }
        func press(card: String? = nil) async { Task { await call.start(card: card) }; await settle() }
        /// Answers the oldest thing owed.
        func answer(_ yes: Bool = true) async {
            if !sound.asked.isEmpty { sound.asked.removeFirst().resume(returning: yes) }
            else if !sound.opening.isEmpty {
                let opening = sound.opening.removeFirst()
                if yes { opening.resume() } else { opening.resume(throwing: PhoneError.unavailable) }
            } else if !home.owed.isEmpty {
                switch home.owed.removeFirst() {
                case .voice(let voice): voice.resume(returning: yes ? "ready" : "unavailable")
                case .start(let start):
                    start.resume(returning: yes ? PhoneCallStarted(started: true, callId: home.started.last)
                        : PhoneCallStarted(started: false, reason: "busy"))
                }
            }
            await settle()
        }
        var owes: Bool { !sound.asked.isEmpty || !sound.opening.isEmpty || !home.owed.isEmpty }
        /// The voice, the microphone, the start and the sound, all answered yes.
        func connect(card: String? = nil) async { await press(card: card); for _ in 0..<4 { await answer() } }
        func push(_ live: PhoneCallLive) { if let id = home.started.last { call.heard(id, live) } }
        func speak(_ sample: Float = 0.5, samples: Int = 1600) async {
            sound.hear?([Float](repeating: sample, count: samples)); await settle()
        }
    }

    /// What a first mate's computer says of calls when the phone reaches it.
    enum Build: CaseIterable { case alpha, stable, beforeCalls }

    /// A first mate's computer on one build. The sample's home answers every read but the one about calls.
    final class Computer: PhoneSocket, @unchecked Sendable {
        private let build: Build, home = PhoneSampleHome(), socket: PhoneSampleSocket
        private let lock = NSLock()
        private var greetings = 0, questions = 0, lists: [String] = []
        /// The contract changes the phone's greeting lists.
        var phoneReads: [String] { lock.withLock { lists } }
        var greeted: Bool { lock.withLock { greetings > 0 } }
        var askedOfCalls: Bool { lock.withLock { questions > 0 } }
        init(_ build: Build) { self.build = build; socket = home.connect() }

        func send(_ message: URLSessionWebSocketTask.Message) async throws {
            guard case .string(let text) = message,
                  let frame = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return }
            if frame["t"] as? String == "hello" {
                lock.withLock { greetings += 1; lists = frame["changes"] as? [String] ?? [] }
                try say(["t": "welcome", "epoch": UUID().uuidString, "seq": 0, "catchUp": "reload", "access": "full",
                         "protocolVersion": PhoneContract.version,
                         "changes": build == .beforeCalls ? [] : [PhoneContract.callsOffered]])
            } else if frame["channel"] as? String == PhoneRequest.callShown.rawValue {
                lock.withLock { questions += 1 }
                try say(["t": "result", "id": frame["id"] ?? 0, "ok": true, "value": ["shown": build == .alpha]])
            } else { try await socket.send(message) }
        }
        private func say(_ frame: [String: Any]) throws {
            socket.deliver(String(decoding: try JSONSerialization.data(withJSONObject: frame), as: UTF8.self))
        }
        func receive() async throws -> URLSessionWebSocketTask.Message { try await socket.receive() }
        func sendPing(pongReceiveHandler: @escaping @Sendable (Error?) -> Void) { socket.sendPing(pongReceiveHandler: pongReceiveHandler) }
        func cancel(with closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) { socket.cancel(with: closeCode, reason: reason) }
        var closeCode: URLSessionWebSocketTask.CloseCode { .invalid }
    }

    // Formal verification, bounded: the captain's "let's gate this to alpha builds for now", over every order of up to
    // three computers a phone reaches in turn: an alpha, a stable release and one from before calls.
    @Test func aCallIsOfferedOnlyWhileTheComputerInReachOffersCalls() async throws {
        var orders: [[Build]] = [], longest: [[Build]] = [[]]
        for _ in 0..<3 {
            longest = longest.flatMap { order in Build.allCases.map { order + [$0] } }
            orders += longest
        }
        #expect(orders.count == 3 + 9 + 27)
        for order in orders {
            let computers = order.map(Computer.init)
            var dials = computers[...]
            let session = ReadOnlySession(mac: JoinedMac(addresses: [], pin: String(repeating: "a", count: 43), deviceID: "phone-1", name: "Studio"),
                                          phone: nil, sampleHome: nil, dialer: { dials.popFirst() ?? Computer(.beforeCalls) })
            #expect(!session.homeOffersCalls, "Offered before any computer said so")
            session.start()
            defer { session.stop() }
            for (index, build) in order.enumerated() {
                let at = "\(order[...index])", computer = computers[index]
                let deadline = ContinuousClock.now + .seconds(20)
                while !computer.greeted || session.contact != "in-reach" || (build != .beforeCalls && !computer.askedOfCalls) {
                    try #require(ContinuousClock.now < deadline, "Not reached and asked at \(at)")
                    try await Task.sleep(for: .milliseconds(1))
                }
                // Answers come in order, so once this one is read the answer about calls has been too.
                _ = try await session.ask(.thread, [.string("sample-photo")])
                #expect(session.homeOffersCalls == (build == .alpha), "Calls offered at \(at)")
                #expect(computer.askedOfCalls == (build != .beforeCalls), "Asked at \(at)")
                computer.cancel(with: .goingAway, reason: nil)
            }
        }
    }

    // The goal's "using the live voice model picked on the home computer": a home answers a phone that does not list this
    // change as if a voice from OpenAI, Amazon Bedrock or OpenRouter were never picked.
    @Test func thePhoneReadsAPickFromEveryVoiceProvider() async throws {
        let computer = Computer(.alpha)
        let session = ReadOnlySession(mac: JoinedMac(addresses: [], pin: String(repeating: "a", count: 43), deviceID: "phone-1", name: "Studio"),
                                      phone: nil, sampleHome: nil, dialer: { computer })
        session.start()
        defer { session.stop() }
        let deadline = ContinuousClock.now + .seconds(20)
        while !computer.greeted {
            try #require(ContinuousClock.now < deadline, "The phone never greeted the computer")
            try await Task.sleep(for: .milliseconds(1))
        }
        #expect(computer.phoneReads.contains(PhoneContract.liveVoiceSources))
    }

    static func silent(_ pcm: Data) -> Bool { pcm.allSatisfy { $0 == 0 } }

    // Formal verification, bounded: from every point of a call (idle, each step of connecting, live, muted, and pressed
    // again after a hang-up while the first was still opening), every order of up to three presses, answers, refusals,
    // drops and microphone frames. Android's PhoneCallTest tries four on its own port; a fourth here takes a minute.
    @Test func theMicrophoneReachesTheHomeOnlyWhileACallIsOnAndOpen() async {
        enum Event: CaseIterable { case press, yes, no, named, hangUp, left, drop, mute, speak }
        var orders = 0
        for steps in 0...7 {
            var tails: [[Event]] = [[]]
            for _ in 0..<3 { tails = tails.flatMap { tail in Event.allCases.map { tail + [$0] } } }
            for tail in tails {
                let bench = Bench(), call = bench.call
                if steps > 0 { await bench.press() }
                for _ in 1..<(steps == 7 ? 4 : max(1, min(steps, 5))) { await bench.answer() }
                if steps == 7 { call.hangUp(); await bench.press() }
                var mutePresses = 0, dropped = false
                if steps == 6 { call.toggleMute(); mutePresses = 1 }
                for event in tail {
                    let sent = bench.home.spoke.count
                    let wasOpen = bench.sound.open
                    switch event {
                    case .press: if !call.on { mutePresses = 0 }; await bench.press()
                    case .yes: await bench.answer()
                    case .no: await bench.answer(false)
                    case .named: bench.push(.connecting); await bench.settle()
                    case .hangUp: call.hangUp(); await bench.settle()
                    case .left: call.left(); await bench.settle()
                    case .drop: dropped = true; call.dropped(); await bench.settle()
                    case .mute: if call.on { mutePresses += 1 }; call.toggleMute()
                    // A frame may still arrive after the sound was stopped.
                    case .speak: await bench.speak()
                    }
                    let said = bench.home.spoke[sent...].contains { !Self.silent($0) }
                    if said != (event == .speak && wasOpen && mutePresses % 2 == 0) {
                        Issue.record("speech sent \(said) after \(tail) from step \(steps)"); return
                    }
                    if [.hangUp, .left, .drop].contains(event), call.on || bench.sound.open {
                        Issue.record("still on after \(event) in \(tail) from step \(steps)"); return
                    }
                }
                while bench.owes { await bench.answer() }
                if bench.sound.open != call.on {
                    Issue.record("microphone open \(bench.sound.open) with the call on \(call.on) after \(tail) from step \(steps)"); return
                }
                // The home ends a call itself when its phone goes; every other call hung up here is ended there.
                call.hangUp(); await bench.settle()
                if !dropped, !tail.contains(.no), Set(bench.home.started) != Set(bench.home.ended) {
                    Issue.record("started \(bench.home.started), ended \(bench.home.ended) after \(tail) from step \(steps)"); return
                }
                orders += 1
            }
        }
        #expect(orders == 8 * 9 * 9 * 9)
    }

    @Test func muteSendsASecondOfSilenceAndNothingSaidBeforeOrAfterIt() async {
        let bench = Bench()
        await bench.connect()
        await bench.speak(samples: 800)
        bench.call.toggleMute()
        for _ in 0..<15 { await bench.speak() }
        // A second at 16 kHz, 16-bit: 32,000 bytes, none of them speech.
        #expect(bench.home.spoke.map(\.count).reduce(0, +) == 32_000)
        #expect(bench.home.spoke.allSatisfy(Self.silent))
        bench.call.toggleMute()
        await bench.speak()
        #expect(bench.home.spoke.last.map(Self.silent) == false)
    }

    @Test func speechIsSentAsSixteenBitLittleEndian() {
        #expect(PhoneSpeechGate.pcm16([0, 1, -1, 2]) == Data([0, 0, 0xff, 0x7f, 0x01, 0x80, 0xff, 0x7f]))
    }

    @Test func theTimerReadsMinutesThenHours() {
        #expect([7.9, 760, 3729].map(PhoneCall.length) == ["0:07", "12:40", "1:02:09"])
    }

    @Test func theCardInFrontFollowsTheCallAndOneChangedWhileItOpenedIsSentOnce() async {
        let bench = Bench()
        await bench.press(card: "a")
        await bench.answer(); await bench.answer()
        bench.call.show(card: "b")
        #expect(bench.home.cards.isEmpty)
        await bench.answer(); await bench.answer()
        bench.call.show(card: "b")
        bench.call.show(card: nil)
        await bench.settle()
        #expect(bench.home.startCards == ["a"])
        #expect(bench.home.cards == ["b", nil])
    }

    @Test func aCallSaysWhyItCouldNotStartOrStopped() async {
        func problem(_ steps: (Bench) async -> Void) async -> PhoneCall.Problem? {
            let bench = Bench(); await bench.press(); await steps(bench)
            #expect(!bench.call.on)
            return bench.call.problem
        }
        #expect(await problem { await $0.answer(false) } == .unavailable)
        #expect(await problem { await $0.answer(); await $0.answer(false) } == .microphone)
        #expect(await problem { for yes in [true, true, false] { await $0.answer(yes) } } == .busy)
        #expect(await problem { for yes in [true, true, true, false] { await $0.answer(yes) } } == .notStarted)
        #expect(await problem { bench in bench.call.dropped() } == .notStarted)
        #expect(await problem { for _ in 0..<4 { await $0.answer() }; $0.push(.ended("provider-closed")) } == .dropped)
        #expect(await problem { for _ in 0..<4 { await $0.answer() }; $0.push(.ended("hung-up")) } == nil)
        #expect(await problem { for _ in 0..<4 { await $0.answer() }; $0.call.left() } == .left)
        #expect(await problem { for _ in 0..<4 { await $0.answer() }; $0.sound.lost?() } == .dropped)
    }

    @Test func speechThatArrivesBeforeTheLoudspeakerOpensIsPlayedOnceItDoesUnlessTheCaptainTalkedOverIt() async {
        let bench = Bench()
        await bench.press()
        for _ in 0..<3 { await bench.answer() }
        bench.push(.audio(Data([1]))); bench.push(.cut); bench.push(.audio(Data([2])))
        #expect(bench.sound.played.isEmpty)
        await bench.answer()
        bench.push(.audio(Data([3])))
        #expect(bench.sound.played == [Data([2]), Data([3])])
    }

    @Test func theCaptionGivesWayToTheRoundItsWordsBecame() {
        var captions = PhoneCallCaptions()
        captions.heard(" What is waiting? "); captions.said("Two "); captions.said("cards.")
        #expect(captions.shown == PhoneCallCaption(you: "What is waiting?", mate: "Two cards."))
        captions.round(spoken: true)
        // The provider often writes the words out after the request they became.
        captions.heard("Start the top one")
        #expect(captions.shown == nil)
        captions.answered()
        captions.heard("And the next?")
        #expect(captions.shown == PhoneCallCaption(you: "And the next?", mate: ""))
    }

    @Test func onlyAMessageSaidOnTheCallTakesTheWordsHeardAfterIt() async throws {
        func turn(_ json: String) throws -> PhoneLastTurn { try JSONDecoder().decode(PhoneLastTurn.self, from: Data(json.utf8)) }
        let typed = try turn(#"{"you":"Typed","askId":"a","reply":null}"#)
        let said = try turn(#"{"you":"Start it","askId":"b","reply":null,"spoken":true,"previous":{"you":"Typed","reply":null}}"#)
        let answered = try turn(#"{"you":"Start it","askId":"b","reply":{"text":"Started."},"spoken":true,"previous":{"you":"Typed","reply":null}}"#)
        let bench = Bench()
        await bench.connect()
        bench.push(.heard("Start"))
        bench.call.turned(from: nil, to: typed)
        #expect(bench.call.caption == nil)
        bench.push(.heard("Start it"))
        #expect(bench.call.caption == PhoneCallCaption(you: "Start it", mate: ""))
        bench.call.turned(from: typed, to: said)
        bench.push(.heard("Start it"))
        #expect(bench.call.caption == nil)
        bench.push(.said("Started."))
        bench.push(.heard("Thanks"))
        bench.call.turned(from: said, to: answered)
        #expect(bench.call.caption == PhoneCallCaption(you: "Thanks", mate: ""))
    }

    /// The frames as `src/shared/liveVoice.ts` writes them.
    @Test func readsWhatTheHomeSaysOnACall() throws {
        func read(_ json: String) throws -> PhoneCallLive? {
            PhoneCallLive.read(try PhoneJSON.read(JSONSerialization.jsonObject(with: Data(json.utf8))))?.live
        }
        #expect(try read(#"{"callId":"c","kind":"state","state":"connecting"}"#) == .connecting)
        #expect(try read(#"{"callId":"c","kind":"state","state":"ended","ended":"busy"}"#) == .ended("busy"))
        #expect(try read(#"{"callId":"c","kind":"audio","pcm":"AQI="}"#) == .audio(Data([1, 2])))
        #expect(try read(#"{"callId":"c","kind":"cut"}"#) == .cut)
        #expect(try read(#"{"callId":"c","kind":"words","who":"captain","text":"Hi"}"#) == .heard("Hi"))
        #expect(try read(#"{"callId":"c","kind":"words","who":"first-mate","text":"Aye"}"#) == .said("Aye"))
        #expect(try read(#"{"callId":"c","kind":"working","open":2}"#) == .working(2))
        #expect(try read(#"{"callId":"c","kind":"later"}"#) == nil)
        #expect(try read(#"{"callId":"c","kind":"state","state":"later"}"#) == nil)
    }

    @Test func aMessageSaidOnACallKeepsItsMark() throws {
        let turn = try JSONDecoder().decode(PhoneLastTurn.self, from: Data(#"{"you":"Start it","reply":null,"spoken":true,"previous":{"you":"Typed","reply":null}}"#.utf8))
        #expect(PhoneConversation.fallback(turn).map(\.spoken) == [true, false])
        let round = try JSONDecoder().decode(PhoneConversationRound.self, from: Data(#"{"id":"1","at":1,"kind":"message","you":"Start it","spoken":true,"reply":null}"#.utf8))
        #expect(round.spoken)
    }
}
