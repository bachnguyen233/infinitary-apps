# Live voice: a call with the first mate

A call is a spoken conversation with the first mate, like a phone call.
A hosted live voice model the person picked hears them and speaks, and the first mate's own turn does anything the app or the crew must do.
To the person the voice is the first mate: it speaks in the first person and never names a hand-off.
Dictation (`docs/architecture.md` §8) is unchanged and stays on this computer; a call is the one place speech leaves it, and only on the person's own provider account.

The window keeps a call in `useCallStore` (`src/renderer/src/call/callController.ts`), which starts it, ends it and is the one thing every control reads, so a call never runs without something on screen saying so.

## Where calls are offered

Calls are in alpha and development builds only, until the captain makes them public.
`callsOffered` (`src/core/call/gate.ts`) reads the running build's own version, never the update channel it follows, and a version that is not exactly `X.Y.Z-alpha.N` counts as stable.

- The first mate's computer decides, since the call runs there: `Calls.start` refuses in a build that offers none, whoever asks, and `inf:call:shown` tells each window (`callsShown`, `src/renderer/src/app/store.ts`) and each phone (`homeOffersCalls` in `ReadOnlySession.swift` and `PhoneSession.kt`).
  A phone asks each time it reaches that computer, so one that updates to another build is asked again; a computer whose welcome lacks `calls-offered` is never asked and offers none.
  The build of a phone app, or of a computer that only shows the first mate, decides nothing.
- Where calls are not offered, the message box has no phone, command search and Keyboard settings list neither call command, its key is refused, the first mate's read of the keys leaves both out, and Settings shows no Live voice group.
  A Gemini key kept on an alpha stays removable: the group then shows with Remove the Gemini key alone.
- Until calls are public, the hand-written docs site pages say nothing of calls or Live voice, and each release note about them opens its title with Alpha only.

## Settings

Settings → Intelligence → Models ends with **Live voice** (`src/renderer/src/settings/LiveVoiceGroup.tsx`), beside Decisions.
It lists every live voice model this computer's sign-ins reach (`LiveVoiceModels.models`, `src/core/call/liveVoiceModels.ts`):

- **Grok Voice** (`grok-voice-latest`), while a Grok subscription sign-in is on and not known to be signed out. xAI's model list leaves it out, so the app lists it for every such sign-in.
- **Gemini live models**, from Google's own model list read with the Gemini key kept for Live voice: each model whose methods include `bidiGenerateContent` (`src/core/call/liveVoiceKeys.ts`).
  The list is read again when Settings asks for the group and when the key changes.
- **GPT-Live 1.1** and **GPT-Realtime-2.1**, while a custom API saved for OpenAI's own address with a key is on ("OpenAI" below).
- **Nova 2.5 Sonic** and **Nova 2 Sonic**, while an Amazon Bedrock account that can open Nova's stream is on ("Nova Sonic" below).
- **Grok Voice through OpenRouter** (`x-ai/grok-voice`), while an OpenRouter account is on and not known to be signed out ("OpenRouter" below).

OpenAI's, Amazon's and OpenRouter's model lists say nothing of who may open these voices, so the app names them itself and the pick's test call says whether the account may use one.
A view from before these sources reads the list without them (`liveVoiceSourcesFor`, `src/core/connection/liveVoiceSourcesCompatibility.ts`).

A pick is kept only after two things:

1. **Its source's approval screen.**
   The first pick from a source opens a consent dialog naming what goes to the provider, what it costs and that nothing is sent until a call (`liveVoiceConsent`, `src/shared/liveVoice.ts`).
   Its version is `LIVE_VOICE_APPROVAL_VERSION`; a newer screen asks again before a call uses that source.
2. **One test call.**
   The model is sent fixed words (`TEST_CALL_WORDS`, `src/core/prompts/liveVoiceCall.ts`) and passes once it both spoke and asked for `work` within `TEST_CALL_MS`.
   A first try with neither within `SILENT_TRY_MS` gets one more, because GPT-Live sometimes lets a session's opening words pass in silence.
   A model that answered without both is marked as one that cannot call, and the earlier pick stays.
   So is one whose provider answers the opening request with HTTP 400 or 404, or refuses the setup's fields, since it does not know the model or what the call asks of it (`guard`, `src/core/call/liveVoiceModels.ts`).
   HTTP 401 or 403 reads as a sign-in problem and 402 or 429 as a limit; neither marks the model.
   A test call whose tries end or run out with neither, and a provider closing the connection during setup, mark nothing: a quota close or an expired token reads the same way, so they say nothing about the model.

**Turn calls off** forgets the pick; approvals stay.

### The Gemini key

The key is a Secrets entry of its own (consumer `live-voice`, `docs/secrets.md`), added through a write-only dialog; nothing reads it back.
Secrets applies it to two requests to Google alone: the live model list, and a one-session token (`auth_tokens`) for each call and test call, which opens within two minutes and holds for at most thirty.
The session itself carries only that token, so the key never reaches the call or its address.

### How long a Gemini call lasts

Google ends an audio session opened without context window compression at fifteen minutes, so each session opens with compression's sliding window (`openGeminiVoice`, `src/core/call/voiceSession.ts`): as its context fills, Google drops the oldest turns and the session goes on.
A call still ends when its connection does, after about ten minutes on earlier Live models and about sixty on the newest, or when its token's thirty minutes run out, after which Google refuses what the call sends; nothing moves a call to a new connection.

### OpenAI

Both voices take the key of a custom API whose address is `https://api.openai.com/v1`; one that gets its key from a command, or points anywhere else, reaches none.
The key stays with the connection's owner (`CustomApiAccountOwner`): it opens the socket itself, to OpenAI's address alone and under the same network and certificate checks as the connection's other requests (`src/core/pi/openAiVoiceSocket.ts`), and Disconnect closes it.
GPT-Realtime speaks the same realtime protocol as Grok Voice, with its own setup fields (`OPENAI_REALTIME`, `src/core/call/voiceSession.ts`).

GPT-Live speaks OpenAI's Live protocol (`src/core/call/gptLiveVoice.ts`).
It calls no tool: it marks the moment it needs work done, and what was asked is read from its own transcript of the person, once the words have settled (`HeardTurns`, `src/core/call/heardTurns.ts`).
A word heard goes into one request and never a second, so a mark with nothing new said is told its work is already under way.
A listening sound joins what the person said on either side of it only when they go on within two seconds (`MID_REQUEST_MS`).
A result longer than one append takes goes in pieces that join back to it exactly (`appendPieces`).
Each result the voice says carries a note that it is the whole result (`wholeResult`): without one, GPT-Live makes up details to go with it.
A result that comes while the person asks for something else waits until the voice has answered or marked those words, because GPT-Live drops the words a result lands on.
That wait ends after four seconds (`ANSWER_MS`), or once the person has paused for two (`MID_REQUEST_MS`) when they are still talking then.
Words it still let pass by then become a request of their own, so the first mate answers them rather than the voice guessing.
The session's clock moves only with the audio it is sent, so the app sends silence until the microphone starts and whenever it sends nothing, as during a mute; GPT-Live sends audio without a pause too, and the app drops the pieces that hold only silence.
The test call's typed words go in as the session opens, since GPT-Live reads a later typed note without starting work.

OpenAI takes speech at 24 kHz, so `upsampler` raises the window's or phone's 16 kHz on the way.

### Nova Sonic

Nova Sonic talks on Amazon Bedrock's two-way stream, signed with the account's AWS profile (`src/core/pi/bedrockVoice.ts`, `src/core/call/novaVoice.ts`).
AWS takes no Bedrock API key on that stream and serves it from some regions only, and an organization's own address is approved for its own requests, so an account with only a key, in another region or on such an address lists no Nova voice.

AWS's client answers only with the voice's first words, which may wait for the person's, so the stream counts as open once AWS accepts the request.
Destroying that client leaves the stream open; only its abort ends one.

A stream holds at most eight minutes.
A longer call moves to a new stream with the conversation so far, in a quiet moment after `NOVA_MOVE_MS` and whatever is being said at `NOVA_MOVE_BY_MS`.
While the next one opens, speech and results wait and then go to exactly one stream in order (`OneStream`); a move that fails leaves the call where it was and tries again.
A result for a request the old stream made is told to the new one in words.

### OpenRouter

Grok Voice through OpenRouter speaks xAI's protocol at OpenRouter's realtime address, with the OpenRouter account's key in the connection's header.
Its approval screen says the call goes to OpenRouter, which passes it on to xAI.

## A call

`inf:call:start` opens a call for the window or phone that asks (`Calls`, `src/core/call/calls.ts`); one call at a time, whichever computer or phone started it.
Its pushes, `inf:call:live`, go to that window or phone alone: state (`connecting`, `live`, `ended` with why), the voice's audio, a cut when the person talks over it, words heard and said, and how many requests are still working.
It ends when the person hangs up (`endCall`), the window goes, the connection to the first mate's computer closes, the provider closes it, or it fails; while a call is on the dictation key is the call's ("Mute") and the ambient music hushes.
A window ends its own call when its connection to the first mate closes, on another computer or its own, since the first mate's word of that end has no connection left to come by: it hears the call end, says The call dropped and no longer has the microphone (`CallsOverLink`, `src/main/callsHere.ts`); every live voice model ends the same way, since the window's side reads only the call's own pushes.
A window that hangs up while the call still opens gives the microphone back as soon as the system hands it over, and ends the call as soon as it learns its name.
`src/renderer/src/call/callController.bounded.test.ts` checks that over every order of starting, hanging up, muting and the answers a start waits for, up to eight events.

### The look

How it is drawn is the design skill's `components/voice/VoiceInput.prompt.md`, "On a call".

- **Call** is the phone at the end of the empty message box, and `call.toggle` (⌥⌘C, `docs/keyboard.md`) does the same.
  Neither starts a call while a recording runs in any field, since the call takes the dictation key that would stop it; the button is then not drawn.
  With no live voice model picked, either opens Settings at the Live voice row and calls nobody (`callFirstMate`, `src/renderer/src/app/shellCommands.ts`).
- During a call the message box grows by one row: End, the voice level, the time and Mute (`CallRow`, `src/renderer/src/design/voice/CallControls.tsx`).
  The box stays open for typing, and a typed message is an ordinary one.
  The voice level shows who speaks: the person's bars, the first mate's line, or the line of work under way while a request has no answer.
- While Settings or a maximized card covers the message box, the top bar shows the call as a chip with the same time, Mute and End (`CoveredCall`, `src/renderer/src/app/CoveredCall.tsx`), so an open microphone is never out of sight.
- The first mate keeps its listening pose for the whole call, and its working one while it works.
- End is one press on its control or `call.toggle`; Escape never ends a call.
  When a control goes away while it holds the keyboard, focus goes to the message box, or to the next control in the top bar.

### The words

What the person was heard to say and what the first mate says back show in the two lines above the message box as they come (`src/renderer/src/call/callCaption.ts`), with the mark that says they were spoken.
They are the window's alone and last one exchange.
Once a spoken request is a message on the record, that round takes their place and carries the mark there and in the conversation (`spoken`, `src/shared/conversation.ts`).
The provider may write the person's words out after the request they became, so words heard between a spoken round and the first mate's next words are that round's own and show nowhere else.

### Mute

Muting stops sending the person's voice; the first mate can still speak, and the call goes on.
Mute is the control in the row or the chip, the command `call.mute`, or a tap of the dictation key.
Holding the dictation key while muted opens the microphone until it comes up; a key that also holds shortcuts opens it only once the press is clearly a hold, and another key pressed with it makes it that key's shortcut (`src/renderer/src/call/callKey.ts`).
The dictation key never dictates during a call, even in a press the call ends under.

Speech not sent yet when the person mutes is dropped, and nothing said while muted is in any piece (`SpeechGate`, `src/renderer/src/call/callAudio.ts`).
After the mute one second of silence follows (`MUTE_TAIL_MS`), then nothing: the provider ends a turn when it hears the person stop, so without it words said just before a mute would wait unanswered.

### A call that ends by itself

One line under the message box says why, with one button (`CallNotice`, `src/renderer/src/app/CallNotice.tsx`):

| What happened | The line | The button |
| --- | --- | --- |
| A call that was on ended without the person, the connection to the first mate's computer included | The call dropped | Call again |
| It could not start | The call could not start | Try again |
| The picked model is not there to call | The live voice model's sign-in or key is gone | Open settings |
| Another window holds a call | A call is already on in another window | Try again |

It goes once the person calls again or sends a message.
A microphone the system refuses shows its own line instead (`docs/composer.md`, "Voice").

### What the voice is told

The voice opens with the served call instructions and one tool, `work` (`src/core/prompts/liveVoiceCall.ts`): it is the first mate, answers small talk and what the card in front says straight away, and calls `work` with the person's own words for anything to do, change or look up.
GPT-Live, which calls no tool, opens with `MARKING_INSTRUCTIONS` instead: the same rules, worded for marking when it needs work.
While work runs it says a short first-person acknowledgement, and it says a result as its own.

### The card in front

The window or phone names the card in front at the start and whenever it changes (`inf:call:card`, in a window `follow` in `callController.ts`); the voice gets its title, words and choices (`cardNote`).
Grok reads no conversation item as context, so on the realtime protocol the card rides the session's instructions; Gemini, GPT-Live and Nova Sonic get it as a note in the conversation that asks no reply.

### The bridge

Each `work` call goes to the first mate's real turn loop (`FirstmateAgent.converse`) as a message marked spoken, with the card in front as its visible card.
A spoken message is saved like a typed one, with `captain_asks.spoken = 1`, and the first mate's wake carries a note that it was spoken: it answers spoken words before any other work in its turn, answers every spoken message since its last reply in one or two short sentences for the ear, puts anything longer and any choice on a card, and asks on a card for an action that needs the person's own typed words (`spokenOnACallNote`, `src/core/orchestrator/wakes.ts`).
A spoken message keeps no captain text (`captainAskText`), so the correction detector and a retry never read it as typed input, and its authority is marked spoken (`ActionAuthority.spoken`), so a direction cannot cite it as heard from `turn` (docs/knowledge.md, "Heard from the captain").
It still passes the holds an ask passes, such as the card-question hold, and the actions that need the person's own typed words and every merge stay on cards.

`CallBridge` (`src/core/call/callBridge.ts`) matches the first mate's replies to the voice's requests:

- A reply answers every open request whose message opened no later than the message it answers; the newest of them is spoken, and the rest are added without a reply of their own, so the voice speaks once.
- A request whose message never opened is answered at once with the failed result.
- A request still open after `WORK_WAIT_MS` is answered with the slow result, which says the answer will come in the conversation, where the first mate's later reply lands.
- A failed first mate turn answers every open request with the failed result.

A reply handed to the live session is the answer to each spoken message it answered (`FirstmateAgent.spokenOnCall`, `docs/task-capture.md` "Answer delivery"), saved before the turn that wrote it is judged, so no output-only retry runs after words the person already heard.
A reply that reaches no live session saves nothing, so its message keeps its retry and notice.

`src/core/call/callBridge.test.ts` checks this over every order of two requests and their replies, failures and waits up to five events.

### Speaking before the turn ends

A spoken message gets no turn of its own: it is served with whatever else waits for the first mate, such as a crewmate's report, and the reply line comes only once the whole turn ends.
So the first mate answers spoken words first and says its answer with `say_on_call` (`src/core/pi/callTool.ts`) as soon as it has it, then goes on with the rest of the turn.
The words take the reply line's own path into the call (`Calls.say`): they stand beside the newest message the turn read, answer the same open requests and count the same way, so every live voice model speaks them alike.
The reply line at the turn's end then finds those requests answered and is not spoken again; a spoken message the turn reads later is still open, so a later say or the closing line answers it.
With no call on, or no open request for a message the turn read, nothing is said and the tool answers so.

### Audio

The window captures with Chromium's echo cancellation, noise suppression and gain control on, at 16 kHz mono, in pieces of about 100 ms (`CallCapture`, `src/renderer/src/call/callAudio.ts`), and plays the voice at 24 kHz in the same window, so the echo canceller hears what it plays.
Audio is only ever in memory: nothing writes it to disk (D-13).
The main process allows the window's microphone during a call even with dictation off (`src/main/callsHere.ts`).

## From another computer

A window that works as a view of another computer (`docs/view.md`) starts the same call: the first mate's computer holds it, with the live voice model picked there, and the provider's sign-in or key never leaves that computer.
The window's speech, the voice's speech and the card in front travel over the paired connection, encrypted end to end, as the rest of the window's work does (`docs/connection.md`).
Straight to the provider would save the hop, but it would hand each device a session secret, reach a server the devices otherwise never meet, and build every provider's protocol again on each phone.

The microphone and the loudspeaker are the window's own, and the window's own program allows the microphone only while a call is on there.
A call ends when its connection ends, and the first mate's word of that end has no connection left to come by, so the window's side ends it there too with the reason `listener-gone` and the microphone closes (`CallsOverLink`, `src/main/callsHere.ts`).
The window offers a call only where that computer's build does ("Where calls are offered"), and a first mate from before calls refuses the start as any call it does not know.

## From a phone

The iPhone, iPad and Android apps hold the same call over the same connection; what they send and hear is the same 16 kHz and 24 kHz speech.
`PhoneCall` is the phone's side, one port in each kit (`PhoneCall.swift`, `PhoneCall.kt`), and `PhoneCallSound` in each app is its microphone and loudspeaker.
A phone offers Call only while the first mate's computer offers calls ("Where calls are offered") and lets the phone act; otherwise the message box has no Call and its key does nothing.

A press of Call goes in this order, so a person is asked for the microphone only when a call can open:

1. The phone asks the home whether a live voice model is picked and its sign-in or key holds (`inf:settings:live-voice`).
   Its hello lists `live-voice-sources`, so a pick from any provider counts.
2. The phone asks for the microphone, the first time only.
3. The home opens the call, and then the phone opens its sound.

A hang-up at any step ends the call there, and a call started right after waits until the one before has its answer and its sound has closed.

**Sound.**
Both apps use the phone's own voice processing, which keeps the voice on the loudspeaker out of the microphone: voice processing on the audio engine on iOS, and the voice-call source with the echo canceller on Android.
A phone that will not open it opens no call.
Speech leaves in pieces of 100 ms; past two seconds of pieces the home has not answered, new speech is dropped rather than heard late.

**Mute.**
While muted the phone sends one second of silence, so the voice answers what was said just before, and then nothing.
Nothing said while muted leaves the phone.

**What ends it.**
End, a lost connection, another app or a phone call taking the sound, and leaving the app each end the call and close the microphone.
Neither app holds a call in the background or behind the lock screen; while a call is on, the screen stays awake.
Showing another computer ends the call too.
A call that ended without End, or could not start, leaves one line under the message box with what to do: Call again, Try again or Open Settings.

**The look** is the window's own in the message box ("The look" above): Call stands where Send does while the box is empty, the box takes the accent's edge and grows by a row with End, who speaks, the time and Mute, and the words of the call stand in the last round's place.
While the message box is out of sight a small chip stands for the row.
A message said on a call wears a voice mark before its bubble.

`PhoneCallTests` (iOS) and `PhoneCallTest` (Android) also try every order of up to three computers a phone reaches, an alpha, a stable release and one from before calls, and check that a call is offered only while the one in reach offers calls.
`PhoneCallTests` (iOS, orders of up to three events from eight starting points) and `PhoneCallTest` (Android, up to four from seven) try every order of a call's nine events, and check that speech leaves only while the call is live and not muted, and that the microphone is shut after every end.

## The record and usage

The person's spoken words reach the record as the messages the first mate answers, marked spoken; the first mate's replies are its own replies.
The provider's transcript of the call stays in the window's memory for captions and goes with it.
A call's tokens land in usage with the task id `live-voice-call`, and a test call's with `live-voice-check`, on the account the call used or as Google's model, so both count as other work (`docs/usage.md`).
Usage holds only what the provider reports: a call's minutes are not recorded, and a provider that reports no tokens, as Grok Voice does, leaves nothing in usage.

## Stand-ins

`VoiceStandIn` (`src/core/call/voiceStandIn.ts`) answers the realtime protocol and OpenAI's Live one for tests and journeys: it accepts the session, answers typed words by asking for work and speaking, and speaks each work result it is asked to reply to; a test makes it hear (`hears`) or say words of its own.
On the Live protocol it speaks only once audio reaches it, and answers that audio with silence, as OpenAI does.
`NovaVoiceStandIn` (`src/core/call/novaVoiceStandIn.ts`) answers Nova's stream in AWS's own wire format, so the shipped AWS client signs and reads it.
`GeminiVoiceStandIn` (`src/core/call/geminiVoiceStandIn.ts`) accepts a Gemini Live session and ends one opened without compression at Google's session length, which a test shortens.
`INFINITARY_LIVE_VOICE_GROK_URL`, `INFINITARY_LIVE_VOICE_GEMINI_URL`, `INFINITARY_LIVE_VOICE_OPENAI_URL` and `INFINITARY_LIVE_VOICE_OPENROUTER_URL` (`src/core/standIns.ts`) point a development run or a journey at a stand-in, and `INFINITARY_BEDROCK_TEST_URL` points Nova's stream at one; the hermetic launcher points the first four at a closed port, so no call in a journey reaches a provider.
The turns of the Grok sign-in a call journey seeds stay on this computer too (`INFINITARY_PROVIDER_ORIGIN`, `docs/e2e-contracts.md`).
A stand-in proves what the app sends and does, never what a real voice model says.

## The call replay

`scripts/live-voice-replay.ts` holds thirty spoken requests (`scripts/live-voice/calls.ts`) with real voices through the app's own list, test call, sessions and call service; only the first mate's turn is written down in advance.
It scores whether each request that needs work asked for it and each that does not was answered straight away (precision, recall, F1 and accuracy), and counts requests asked twice, results never spoken, long silences, and words that tell the person someone else does the work.
`--muted` mutes the caller between requests, as Mute does.
Run it by hand when a voice, its adapter or the call instructions change: it spends money on the key in its environment, so nothing runs it in CI.
