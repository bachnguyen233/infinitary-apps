import { callsOffered } from "@core/call/gate";
import { VoiceStandIn } from "@core/call/voiceStandIn";
import { contractChange } from "@core/connection/contractChanges";
import { LIVE_VOICE_SOURCES_CHANGE } from "@core/connection/liveVoiceSourcesCompatibility";
import { LIVE_VOICE_CALLS } from "@core/connection/secretConsumersCompatibility";
import type { Core } from "@core/index";
import { CHOICE_ATTACHMENTS } from "@shared/choiceCarried";
import {
  DEFAULT_LIVE_VOICE,
  GROK_VOICE_MODEL,
  LIVE_VOICE_APPROVAL_VERSION,
} from "@shared/liveVoice";
import { seedGrokVoicePicked } from "./liveVoiceHome";

/** The changes a computer from before calls leaves out of its welcome, with the choice attachments that came before them. */
export const BEFORE_CALLS = [
  contractChange(CHOICE_ATTACHMENTS),
  LIVE_VOICE_CALLS,
  contractChange("calls-offered"),
  LIVE_VOICE_SOURCES_CHANGE,
];

/**
 * The computer's side of the call part (scripts/phone-test-plan.ts; docs/live-voice.md, "From a phone"): the voice a
 * call from the phone opens, standing in for xAI's realtime address, and what the journey has it hear and say. Every
 * answer is fixed, so it shows what the phone and its computer send and draw, never what a real voice says.
 */
export async function startPhoneCall(userData: string) {
  seedGrokVoicePicked(userData);
  const voice = new VoiceStandIn();
  process.env.INFINITARY_LIVE_VOICE_GROK_URL = await voice.start();
  return {
    command: (core: Core, command: string, body: () => Promise<string>) =>
      phoneCallControls(core, voice)(command, body),
    stop: () => {
      delete process.env.INFINITARY_LIVE_VOICE_GROK_URL;
      return voice.stop();
    },
  };
}

/** A piece of 16-bit speech as loud as the phone's test tone, against the silence a muted phone sends. */
const loud = (pcm: Buffer) => {
  for (let at = 0; at + 1 < pcm.length; at += 2)
    if (Math.abs(pcm.readInt16LE(at)) > 1_000) return true;
  return false;
};

function phoneCallControls(core: Core, voice: VoiceStandIn) {
  const pick = (picked: boolean) => {
    core.services.settings.setLiveVoice({
      ...DEFAULT_LIVE_VOICE,
      pick: picked ? { source: "xai", model: GROK_VOICE_MODEL } : null,
      approvals: { xai: LIVE_VOICE_APPROVAL_VERSION },
    });
    return { picked };
  };
  const state = () => {
    const speech = voice.received
      .filter((sent) => sent.type === "input_audio_buffer.append")
      .map((sent) => Buffer.from(String(sent.audio), "base64"));
    return {
      opened: voice.urls.length,
      closed: voice.closes,
      instructions: voice.instructions() ?? "",
      pieces: speech.length,
      loud: speech.filter(loud).length,
    };
  };
  /** Answers one of this part's commands; undefined for any other. */
  return async (command: string, body: () => Promise<string>): Promise<unknown> => {
    switch (command) {
      case "GET call-state":
        return state();
      case "POST call-voice-picked":
        return pick(true);
      case "POST call-voice-unpicked":
        return pick(false);
      case "POST call-heard":
        voice.hears(await body());
        return state();
      case "POST call-say":
        voice.say(await body());
        return state();
      case "POST call-ask":
        voice.askForWork(await body());
        return state();
      // The computer comes back as a stable release or an alpha, judged by the core's own gate; a phone asks again once
      // it reaches the computer, so the journey drops the connection around this.
      case "POST call-build": {
        const version = await body();
        core.services.calls["options"].offered = callsOffered({ packaged: true, version });
        return { offered: core.services.calls.offered };
      }
      case "POST call-hang-up":
        voice.hangUp();
        return state();
      // A second card beside the join's own, so the captain can look at another one during a call.
      case "POST call-card":
        core.services.supervisor.addFirstmateCard({
          id: "phone-call-card",
          title: "Name the harbour",
          body: "<p>Two names fit the new harbour.</p>",
          actions: [{ id: "ok", label: "Use it", default: true }],
        });
        return { title: "Name the harbour" };
    }
  };
}
