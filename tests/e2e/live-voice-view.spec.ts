import { expect, type Page, test } from "@playwright/test";
import { GrokVoiceStandIn } from "../../src/core/call/grokVoiceStandIn";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import type { CallLive } from "../../src/shared/liveVoice";
import { seedGrokVoicePicked } from "../helpers/liveVoiceHome";
import { scratchDir } from "../helpers/scratchDirs";
import { type LaunchedApp, launchApp } from "./launch";
import { startMockProvider } from "./mockProvider";

/**
 * A call with the first mate from another computer (docs/live-voice.md, "From
 * another computer"), from the approved call plan: the person's other
 * computers "start the same call with the home computer's first mate, using
 * the live voice model picked on the home computer", and "each view sends its
 * own card in front to the same call bridge". Two copies of the app joined
 * over the real paired connection: the voice opens from the first mate's
 * computer alone, hears this window and knows its card, its words reach this
 * window and not the first mate's own, a second call is refused while one is
 * on, and a connection that drops ends the call at both ends with this
 * window's microphone no longer allowed, until a new call starts once the
 * first mate's computer is back.
 *
 * The voice is the stand-in for xAI's realtime address, and the microphone
 * Chromium's fake device, under the app's own permission answer.
 */

const CARDS = { harbour: "Name the harbour", tide: "The evening tide is in" } as const;

function seedHome(dir: string): void {
  const db = openDatabase(dir);
  const cards = new CardStore(db);
  for (const [id, title] of Object.entries(CARDS))
    cards.upsert({
      id,
      title,
      body: "<p>Two choices fit.</p>",
      actions: [{ id: "ok", label: "Use it", default: true }],
      author: "firstmate",
      priority: 50,
      meta: "harbour",
      status: "ready",
      createdAt: Date.now(),
    });
  db.close();
  seedGrokVoicePicked(dir);
}

type Heard = { callHeard?: CallLive[] };

const listen = (page: Page) =>
  page.evaluate(() => {
    const heard: CallLive[] = [];
    (window as unknown as Heard).callHeard = heard;
    window.infinitary.voice.onCall((live) => heard.push(live));
  });
const heard = (page: Page) => page.evaluate(() => (window as unknown as Heard).callHeard ?? []);
const startCall = (page: Page, cardId: string) =>
  page.evaluate((id) => window.infinitary.voice.callStart({ cardId: id }), cardId);
/** Whether the app lets this window open its microphone now. */
const microphoneOpens = (page: Page) =>
  page.evaluate(() =>
    navigator.mediaDevices.getUserMedia({ audio: true }).then(
      (stream) => {
        for (const track of stream.getTracks()) track.stop();
        return true;
      },
      () => false,
    ),
  );

test("another computer holds the same call with its own card, and loses it with the connection", async () => {
  test.setTimeout(180_000);
  const voice = new GrokVoiceStandIn();
  const url = await voice.start();
  const proDir = scratchDir("infinitary-call-home-");
  seedHome(proDir);
  const provider = await startMockProvider();
  const launchPro = () =>
    launchApp({
      userDataDir: proDir,
      reuseMockProvider: provider,
      env: { INFINITARY_DEVICE_NAME: "MacBook Pro", INFINITARY_LIVE_VOICE_GROK_URL: url },
    });
  let pro = await launchPro();
  let air: LaunchedApp | undefined;
  try {
    const invite = await pro.page.evaluate(() => window.infinitary.devices.invite({ kind: "mac" }));
    // No voice address of its own: a call this window opened itself would reach a closed port.
    air = await launchApp({
      useAppMediaPermissions: true,
      env: { INFINITARY_DEVICE_NAME: "MacBook Air" },
    });
    const view = air.page;
    // Joining starts the window over, so its answer may never return to this page.
    await view.evaluate((link) => {
      void window.infinitary.devices.join(link);
    }, invite.link);
    const contact = view.locator("[data-remote-control]");
    await expect(contact).toHaveAttribute("data-remote-control", "in-reach");
    await listen(pro.page);
    await listen(view);

    const callId = await test.step("the call opens from here, on this window's card", async () => {
      const started = await startCall(view, "harbour");
      if (!started.started) throw new Error(`No call started: ${started.reason}`);
      expect(voice.urls).toHaveLength(1);
      await expect.poll(() => voice.instructions()).toContain(CARDS.harbour);
      expect(await microphoneOpens(view)).toBe(true);
      return started.callId;
    });

    await test.step("speech, words and the card in front pass between this window and the voice", async () => {
      await view.evaluate(([id, pcm]) => window.infinitary.voice.callAudio(id, pcm), [
        callId,
        btoa("\0".repeat(3200)),
      ] as const);
      await expect
        .poll(() => voice.received.some((sent) => sent.type === "input_audio_buffer.append"))
        .toBe(true);
      voice.say("Two names fit.");
      await expect
        .poll(() => heard(view))
        .toContainEqual({ kind: "words", callId, who: "first-mate", text: "Two names fit." });
      await view.evaluate((id) => window.infinitary.voice.callCard(id, "tide"), callId);
      await expect.poll(() => voice.instructions()).toContain(CARDS.tide);
      expect(voice.instructions()).not.toContain(CARDS.harbour);
      expect(await heard(pro.page)).toEqual([]);
    });

    await test.step("a second call from the first mate's own window is refused and ends nothing", async () => {
      expect(await startCall(pro.page, "harbour")).toEqual({ started: false, reason: "busy" });
      expect(voice.closes).toBe(0);
    });

    const freshness = (said: string) =>
      expect(contact).toHaveAttribute("data-freshness", said, { timeout: 30_000 });
    await test.step("a dropped connection ends the call here and at the voice, and shuts the microphone", async () => {
      await pro.close();
      await expect
        .poll(() => heard(view))
        .toContainEqual({ kind: "state", callId, state: "ended", ended: "listener-gone" });
      expect(await microphoneOpens(view)).toBe(false);
      await expect.poll(() => voice.closes).toBe(1);
      await freshness("out-of-reach");
    });

    await test.step("the first mate's computer is back, and the next call starts from here", async () => {
      pro = await launchPro();
      await freshness("live");
      const again = await startCall(view, "tide");
      if (!again.started) throw new Error(`No call started: ${again.reason}`);
      expect(voice.urls).toHaveLength(2);
      expect(await microphoneOpens(view)).toBe(true);
      await view.evaluate((id) => window.infinitary.voice.callEnd(id), again.callId);
      await expect.poll(() => voice.closes).toBe(2);
      expect(await microphoneOpens(view)).toBe(false);
    });
  } finally {
    // This window goes first: one that has lost its home keeps listening for it (docs/devices.md, "Finding the home again").
    await air?.close();
    await pro.close();
    await provider.close();
    await voice.stop();
  }
});
