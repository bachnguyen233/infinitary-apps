package com.getinfinitary.kit

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * A call from the phone (docs/live-voice.md, "From a phone"), the iPhone's `PhoneCallTests`: the captain's "it should
 * feel like a phone call with the first mate", and the plan's rule that the microphone is open only while a call is on.
 */
class PhoneCallTest {
    @Before fun words() = EnglishWords.use()

    /** The home's side, answering when a test says so, and what it was asked. */
    private class Home : PhoneCallLink {
        val voices = ArrayDeque<CompletableDeferred<String>>()
        val starts = ArrayDeque<CompletableDeferred<PhoneCallStarted>>()
        val started = mutableListOf<String>()
        val spoke = mutableListOf<ByteArray>()
        val cards = mutableListOf<String?>()
        val ended = mutableListOf<String>()
        val startCards = mutableListOf<String?>()

        override suspend fun liveVoiceState(): String = CompletableDeferred<String>().also(voices::add).await()
        override suspend fun startCall(card: String?): PhoneCallStarted {
            startCards += card; started += "call-${started.size + 1}"
            return CompletableDeferred<PhoneCallStarted>().also(starts::add).await()
        }
        override suspend fun sendSpeech(callId: String, pcm: ByteArray) { spoke += pcm }
        override suspend fun showOnCall(callId: String, card: String?) { cards += card }
        override suspend fun endCall(callId: String) { ended += callId }
    }

    /** The phone's sound: `start` and the microphone's question settle when a test says so. */
    private class Sound : PhoneCallAudio {
        val asked = ArrayDeque<CompletableDeferred<Boolean>>()
        val opening = ArrayDeque<CompletableDeferred<Unit>>()
        var open = false
        var hear: ((FloatArray) -> Unit)? = null
        var lost: (() -> Unit)? = null
        val played = mutableListOf<Int>()
        override val speaking = false
        override val level = 0.0
        override suspend fun allowed(): Boolean = CompletableDeferred<Boolean>().also(asked::add).await()
        override suspend fun start(hear: (FloatArray) -> Unit, lost: () -> Unit) {
            CompletableDeferred<Unit>().also(opening::add).await()
            open = true; this.hear = hear; this.lost = lost
        }
        override fun play(pcm: ByteArray) { played += pcm[0].toInt() }
        override fun cut() {}
        override fun stop() { open = false }
    }

    private class Bench {
        private val scheduler = TestCoroutineScheduler()
        private val scope = CoroutineScope(StandardTestDispatcher(scheduler) + SupervisorJob())
        val home = Home()
        val sound = Sound()
        val call = PhoneCall(scope, home) { 0 }.also { it.audio = sound }

        fun settle() = scheduler.runCurrent()
        fun press(card: String? = null) { call.start(card); settle() }
        /** Answers the oldest thing owed. */
        fun answer(yes: Boolean = true) {
            when {
                sound.asked.isNotEmpty() -> sound.asked.removeFirst().complete(yes)
                sound.opening.isNotEmpty() -> sound.opening.removeFirst().let { if (yes) it.complete(Unit) else it.completeExceptionally(PhoneError.Unavailable) }
                home.voices.isNotEmpty() -> home.voices.removeFirst().complete(if (yes) "ready" else "unavailable")
                home.starts.isNotEmpty() -> home.starts.removeFirst()
                    .complete(if (yes) PhoneCallStarted(true, home.started.last()) else PhoneCallStarted(false, reason = "busy"))
            }
            settle()
        }
        val owes: Boolean get() = sound.asked.isNotEmpty() || sound.opening.isNotEmpty() || home.voices.isNotEmpty() || home.starts.isNotEmpty()
        /** The voice, the microphone, the start and the sound, all answered yes. */
        fun connect(card: String? = null) { press(card); repeat(4) { answer() } }
        fun push(live: PhoneCallLive) { home.started.lastOrNull()?.let { call.heard(it, live) }; settle() }
        fun speak(samples: Int = 1600) { sound.hear?.invoke(FloatArray(samples) { 0.5f }); settle() }
        fun close() = scope.cancel()
    }

    private fun silent(pcm: ByteArray) = pcm.all { it == 0.toByte() }

    private enum class Event { Press, Yes, No, Named, HangUp, Left, Drop, Mute, Speak }

    /** What a first mate's computer says of calls when the phone reaches it. */
    private enum class Build { Alpha, Stable, BeforeCalls }

    // Formal verification, bounded: the captain's "let's gate this to alpha builds for now", over every order of up to
    // three computers a phone reaches in turn: an alpha, a stable release and one from before calls.
    @Test fun aCallIsOfferedOnlyWhileTheComputerInReachOffersCalls() = runTest {
        var orders = listOf(emptyList<Build>())
        repeat(3) { orders = orders + orders.flatMap { order -> Build.entries.map { order + it } } }
        orders = orders.distinct().filter { it.isNotEmpty() }
        assertEquals(3 + 9 + 27, orders.size)
        for (order in orders) {
            val computers = order.map { build -> StandInComputer(mapOf(PhoneRequest.`callShown`.raw to StandInComputer.json(mapOf("shown" to (build == Build.Alpha))))) }
            val dials = ArrayDeque(computers)
            val session = PhoneSession(
                mac = JoinedMac(listOf("192.168.1.20:47623"), "a".repeat(43), "phone-1", "Studio"),
                dialer = { dials.removeFirstOrNull() ?: throw PhoneSocketEnded(null) },
                scope = backgroundScope, appVersion = "1.0.0",
                now = { testScheduler.currentTime }, wall = { testScheduler.currentTime }, random = { 1.0 },
                decoding = StandardTestDispatcher(testScheduler),
            )
            session.start(); runCurrent()
            order.forEachIndexed { index, build ->
                val at = "${order.take(index + 1)}"
                val computer = computers[index]
                while (computer.sent.isEmpty()) { advanceTimeBy(1_000); runCurrent() }
                val lists = if (build == Build.BeforeCalls) emptyList() else listOf(PhoneContract.callsOffered)
                computer.welcome(seq = 0, catchUp = "reload", changes = lists); runCurrent()
                if (index == 0) assertFalse("Offered before the computer said so, at $at", session.homeOffersCalls.value)
                repeat(3) { computer.answer(); runCurrent() }
                assertTrue("Out of reach at $at", session.reach.value == PhoneReach.InReach)
                assertEquals("Calls offered at $at", build == Build.Alpha, session.homeOffersCalls.value)
                assertEquals("Asked at $at", build != Build.BeforeCalls, computer.invokes.any { it["channel"].text == PhoneRequest.`callShown`.raw })
                computer.inbox.close(); runCurrent()
            }
            session.stop(); runCurrent()
        }
    }

    // The goal's "using the live voice model picked on the home computer": a home answers a phone that does not list this
    // change as if a voice from OpenAI, Amazon Bedrock or OpenRouter were never picked.
    @Test fun thePhoneReadsAPickFromEveryVoiceProvider() = runTest {
        val computer = StandInComputer(emptyMap())
        val session = PhoneSession(
            mac = JoinedMac(listOf("192.168.1.20:47623"), "a".repeat(43), "phone-1", "Studio"),
            dialer = { computer },
            scope = backgroundScope, appVersion = "1.0.0",
            now = { testScheduler.currentTime }, wall = { testScheduler.currentTime }, random = { 1.0 },
            decoding = StandardTestDispatcher(testScheduler),
        )
        session.start(); runCurrent()
        val hello = computer.sent.first { it["t"].text == "hello" }
        assertTrue("The greeting lists the voices' providers", hello["changes"].list.any { it.text == PhoneContract.liveVoiceSources })
        session.stop(); runCurrent()
    }

    // Formal verification, bounded: from every point of a call (idle, each step of connecting, live, muted), every order
    // of up to four presses, answers, refusals, drops and microphone frames.
    @Test fun theMicrophoneReachesTheHomeOnlyWhileACallIsOnAndOpen() {
        var tails = listOf(emptyList<Event>())
        repeat(4) { tails = tails.flatMap { tail -> Event.entries.map { tail + it } } }
        var orders = 0
        for (steps in 0..6) for (tail in tails) {
            val at = "$tail from step $steps"
            val bench = Bench()
            val call = bench.call
            if (steps > 0) bench.press()
            repeat(steps.coerceIn(1, 5) - 1) { bench.answer() }
            var mutePresses = 0
            var dropped = false
            if (steps == 6) { call.toggleMute(); mutePresses = 1 }
            for (event in tail) {
                val sent = bench.home.spoke.size
                val wasOpen = bench.sound.open
                when (event) {
                    Event.Press -> { if (!call.on) mutePresses = 0; bench.press() }
                    Event.Yes -> bench.answer()
                    Event.No -> bench.answer(false)
                    Event.Named -> bench.push(PhoneCallLive.Connecting)
                    Event.HangUp -> { call.hangUp(); bench.settle() }
                    Event.Left -> { call.left(); bench.settle() }
                    Event.Drop -> { dropped = true; call.dropped(); bench.settle() }
                    Event.Mute -> { if (call.on) mutePresses += 1; call.toggleMute() }
                    // A frame may still arrive after the sound was stopped.
                    Event.Speak -> bench.speak()
                }
                val said = bench.home.spoke.drop(sent).any { !silent(it) }
                assertEquals("speech sent after $at", event == Event.Speak && wasOpen && mutePresses % 2 == 0, said)
                if (event in setOf(Event.HangUp, Event.Left, Event.Drop))
                    assertFalse("still on after $event in $at", call.on || bench.sound.open)
            }
            while (bench.owes) bench.answer()
            assertEquals("the microphone is open as the call is on after $at", call.on, bench.sound.open)
            // The home ends a call itself when its phone goes; every other call hung up here is ended there.
            call.hangUp(); bench.settle()
            if (!dropped && Event.No !in tail) assertEquals("ended at the home after $at", bench.home.started.toSet(), bench.home.ended.toSet())
            bench.close()
            orders += 1
        }
        assertEquals(7 * 9 * 9 * 9 * 9, orders)
    }

    @Test fun muteSendsASecondOfSilenceAndNothingSaidBeforeOrAfterIt() {
        val bench = Bench()
        bench.connect()
        bench.speak(samples = 800)
        bench.call.toggleMute()
        repeat(15) { bench.speak() }
        // A second at 16 kHz, 16-bit: 32,000 bytes, none of them speech.
        assertEquals(32_000, bench.home.spoke.sumOf { it.size })
        assertTrue(bench.home.spoke.all(::silent))
        bench.call.toggleMute()
        bench.speak()
        assertFalse(silent(bench.home.spoke.last()))
    }

    @Test fun speechIsSentAsSixteenBitLittleEndian() {
        assertArrayEquals(byteArrayOf(0, 0, -1, 0x7f, 0x01, -128, -1, 0x7f), PhoneSpeechGate.pcm16(floatArrayOf(0f, 1f, -1f, 2f)))
    }

    @Test fun theTimerReadsMinutesThenHours() {
        assertEquals(listOf("0:07", "12:40", "1:02:09"), listOf(7_900L, 760_000L, 3_729_000L).map(PhoneCall::length))
    }

    @Test fun theCardInFrontFollowsTheCallAndOneChangedWhileItOpenedIsSentOnce() {
        val bench = Bench()
        bench.press("a")
        bench.answer(); bench.answer()
        bench.call.show("b")
        bench.settle()
        assertEquals(emptyList<String?>(), bench.home.cards)
        bench.answer(); bench.answer()
        bench.call.show("b")
        bench.call.show(null)
        bench.settle()
        assertEquals(listOf("a"), bench.home.startCards)
        assertEquals(listOf("b", null), bench.home.cards)
    }

    @Test fun aCallSaysWhyItCouldNotStartOrStopped() {
        fun problem(steps: Bench.() -> Unit): PhoneCall.Problem? {
            val bench = Bench()
            bench.press(); bench.steps()
            assertFalse(bench.call.on)
            return bench.call.shown.value.problem
        }
        fun Bench.answers(vararg yes: Boolean) = yes.forEach(::answer)
        assertEquals(PhoneCall.Problem.Unavailable, problem { answers(false) })
        assertEquals(PhoneCall.Problem.Microphone, problem { answers(true, false) })
        assertEquals(PhoneCall.Problem.Busy, problem { answers(true, true, false) })
        assertEquals(PhoneCall.Problem.NotStarted, problem { answers(true, true, true, false) })
        assertEquals(PhoneCall.Problem.NotStarted, problem { call.dropped() })
        assertEquals(PhoneCall.Problem.Dropped, problem { answers(true, true, true, true); push(PhoneCallLive.Ended("provider-closed")) })
        assertNull(problem { answers(true, true, true, true); push(PhoneCallLive.Ended("hung-up")) })
        assertEquals(PhoneCall.Problem.Left, problem { answers(true, true, true, true); call.left() })
        assertEquals(PhoneCall.Problem.Dropped, problem { answers(true, true, true, true); sound.lost?.invoke() })
    }

    @Test fun speechThatArrivesBeforeTheLoudspeakerOpensIsPlayedOnceItDoesUnlessTheCaptainTalkedOverIt() {
        val bench = Bench()
        bench.press()
        repeat(3) { bench.answer() }
        bench.push(PhoneCallLive.Audio(byteArrayOf(1))); bench.push(PhoneCallLive.Cut); bench.push(PhoneCallLive.Audio(byteArrayOf(2)))
        assertEquals(emptyList<Int>(), bench.sound.played)
        bench.answer()
        bench.push(PhoneCallLive.Audio(byteArrayOf(3)))
        assertEquals(listOf(2, 3), bench.sound.played)
    }

    @Test fun theCaptionGivesWayToTheRoundItsWordsBecame() {
        val captions = PhoneCallCaptions()
        captions.heard(" What is waiting? "); captions.said("Two "); captions.said("cards.")
        assertEquals(PhoneCallCaption("What is waiting?", "Two cards."), captions.shown)
        captions.round(spoken = true)
        // The provider often writes the words out after the request they became.
        captions.heard("Start the top one")
        assertNull(captions.shown)
        captions.answered()
        captions.heard("And the next?")
        assertEquals(PhoneCallCaption("And the next?", ""), captions.shown)
    }

    @Test fun onlyAMessageSaidOnTheCallTakesTheWordsHeardAfterIt() {
        fun turn(json: String) = PhoneLastTurn.read(PhoneJson.parse(json))
        val typed = turn("""{"you":"Typed","askId":"a","reply":null}""")
        val said = turn("""{"you":"Start it","askId":"b","reply":null,"spoken":true,"previous":{"you":"Typed","reply":null}}""")
        val answered = turn("""{"you":"Start it","askId":"b","reply":{"text":"Started."},"spoken":true,"previous":{"you":"Typed","reply":null}}""")
        val bench = Bench()
        bench.connect()
        bench.push(PhoneCallLive.Heard("Start"))
        bench.call.turned(null, typed)
        assertNull(bench.call.shown.value.caption)
        bench.push(PhoneCallLive.Heard("Start it"))
        assertEquals(PhoneCallCaption("Start it", ""), bench.call.shown.value.caption)
        bench.call.turned(typed, said)
        bench.push(PhoneCallLive.Heard("Start it"))
        assertNull(bench.call.shown.value.caption)
        bench.push(PhoneCallLive.Said("Started."))
        bench.push(PhoneCallLive.Heard("Thanks"))
        bench.call.turned(said, answered)
        assertEquals(PhoneCallCaption("Thanks", ""), bench.call.shown.value.caption)
    }

    /** The frames as `src/shared/liveVoice.ts` writes them. */
    @Test fun readsWhatTheHomeSaysOnACall() {
        fun read(json: String) = PhoneCallLive.read(PhoneJson.parse(json))?.second
        assertEquals(PhoneCallLive.Connecting, read("""{"callId":"c","kind":"state","state":"connecting"}"""))
        assertEquals(PhoneCallLive.Ended("busy"), read("""{"callId":"c","kind":"state","state":"ended","ended":"busy"}"""))
        assertArrayEquals(byteArrayOf(1, 2), (read("""{"callId":"c","kind":"audio","pcm":"AQI="}""") as PhoneCallLive.Audio).pcm)
        assertEquals(PhoneCallLive.Cut, read("""{"callId":"c","kind":"cut"}"""))
        assertEquals(PhoneCallLive.Heard("Hi"), read("""{"callId":"c","kind":"words","who":"captain","text":"Hi"}"""))
        assertEquals(PhoneCallLive.Said("Aye"), read("""{"callId":"c","kind":"words","who":"first-mate","text":"Aye"}"""))
        assertEquals(PhoneCallLive.Working(2), read("""{"callId":"c","kind":"working","open":2}"""))
        assertNull(read("""{"callId":"c","kind":"later"}"""))
        assertNull(read("""{"callId":"c","kind":"state","state":"later"}"""))
    }

    @Test fun aMessageSaidOnACallKeepsItsMark() {
        val turn = PhoneLastTurn.read(PhoneJson.parse("""{"you":"Start it","reply":null,"spoken":true,"previous":{"you":"Typed","reply":null}}"""))
        assertEquals(listOf(true, false), PhoneConversation.fallback(turn).map { it.spoken })
        assertTrue(PhoneConversationRound.read(PhoneJson.parse("""{"id":"1","at":1,"kind":"message","you":"Start it","spoken":true,"reply":null}""")).spoken)
    }
}
