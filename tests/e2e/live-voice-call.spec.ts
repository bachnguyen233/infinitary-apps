import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { VoiceStandIn } from "../../src/core/call/voiceStandIn";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { SettingsStore } from "../../src/core/storage/settingsStore";
import type { Card } from "../../src/shared/cards";
import * as m from "../../src/shared/i18n/messages.generated";
import {
  GPT_LIVE_MODEL,
  GROK_VOICE_MODEL,
  GROK_VOICE_NAME,
  LIVE_VOICE_APPROVAL_VERSION,
} from "../../src/shared/liveVoice";
import { seedGrokSubscription } from "../helpers/liveVoiceHome";
import { seedOpenAiConnection } from "../helpers/openAiConnection";
import { scratchDir } from "../helpers/scratchDirs";
import { seedAccountRegistry } from "./accountFixtures";
import { DICTATION_KEY, holdPastTheHold, voiceSettled } from "./dictation";
import { bubbleWords, conversation, mateBubble, yourBubble } from "./lastTurn";
import { type LaunchedApp, launchApp } from "./launch";
import { promptInput } from "./prompt";
import { readSavedData } from "./savedData";
import {
  CALL_ANSWER_REPLY,
  CALL_ANSWER_TITLE,
  CALL_REQUEST,
  callAnswer,
} from "./scenarios/callAnswer";
import { shownCard } from "./stack";
import {
  commandSearch,
  focusOn,
  pressKey,
  pressWindowKey,
  runFromSearch,
  typeInto,
} from "./windowKeys";

/**
 * INF-13678, from the captain's words: "we should have a type of models
 * called 'live voice models', just like how we have 'decision models'" and
 * "a real time continuous chat experience ... like a phone call with the
 * first mate". With a Grok subscription sign-in, Settings > Intelligence >
 * Models lists Grok Voice under Live voice; picking it goes through its
 * approval screen and one test call, by keyboard alone; then ⌥⌘C starts a
 * call whose microphone asks for echo cancellation, whose spoken request
 * reaches the first mate as a message marked spoken, and ⌥⌘C again hangs up.
 *
 * The voice is a stand-in for xAI's realtime address (docs/live-voice.md,
 * "Stand-ins"), so this shows what the app sends and does, never what a
 * real voice model says. The microphone is Chromium's fake device.
 */

let launched: LaunchedApp | undefined;
let standIn: VoiceStandIn | undefined;

test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
  await standIn?.stop();
  standIn = undefined;
});

const choiceOf = (group: Locator, model: string, provider: string) =>
  group.getByRole("button", {
    name: m.settingsLiveVoiceTalkThrough({
      model: m.settingsLiveVoiceLine({ model, provider }),
    }),
  });

/** Opens the list of models with the keyboard. */
async function openModels({ page }: LaunchedApp, group: Locator) {
  const actions = group
    .locator("[data-live-voice-row]")
    .getByRole("button", { name: m.settingsLiveVoiceActions() });
  await focusOn(actions);
  await pressKey(actions, "Enter");
  const models = page.getByRole("menuitem", { name: m.settingsLiveVoiceModels() });
  await focusOn(models);
  await pressKey(models, "Enter");
}

/** Picks a listed model with the keyboard, through its approval screen and test call. */
async function pick({ page }: LaunchedApp, group: Locator, name: string, provider: string) {
  const choice = choiceOf(group, name, provider);
  await focusOn(choice);
  await pressKey(choice, "Enter");
  const approval = page.getByRole("dialog", {
    name: m.settingsLiveVoiceTurnOnTitle({ model: name }),
  });
  await expect(approval).toBeVisible();
  const turnOn = approval.getByRole("button", { name: m.settingsLiveVoiceTurnOn() });
  await focusOn(turnOn);
  await pressKey(turnOn, "Enter");
  await expect(group.locator("[data-live-voice-row]")).toContainText(
    m.settingsLiveVoiceLine({ model: name, provider }),
  );
}

/**
 * Keeps the first mate on the stand-in model, which answers its turns: the
 * Grok sign-in these journeys seed would otherwise take it, and the launcher
 * sends Grok's turns to a closed port.
 */
async function keepFirstmateOnStandIn(page: Page): Promise<void> {
  await page.evaluate(() =>
    window.infinitary.settings.setFirstmateModel({ provider: "fm-mock", id: "mock-1" }),
  );
}

async function openIntelligence(app: LaunchedApp): Promise<Locator> {
  await pressWindowKey(app.app, ",", ["meta"]);
  const tab = app.page.locator('[role="tab"][id$="-tab-subscriptions"]');
  await focusOn(tab);
  await pressKey(tab, "Enter");
  const group = app.page.locator('[data-slot-group="live-voice"]');
  await expect(group).toBeVisible();
  return group;
}

const savedPick = (userDataDir: string) =>
  readSavedData(userDataDir, (db) => new SettingsStore(db).getLiveVoice().pick);

const spokenMessages = (userDataDir: string) =>
  readSavedData(
    userDataDir,
    (db) =>
      db.prepare("SELECT text FROM captain_asks WHERE spoken = 1 ORDER BY at").all() as {
        text: string;
      }[],
  );

test("a Grok subscription's Grok Voice is picked by keyboard after its test call, and ⌥⌘C holds a call with it", async () => {
  standIn = new VoiceStandIn();
  const url = await standIn.start();
  const userDataDir = scratchDir("infinitary-live-voice-call-");
  seedAccountRegistry(userDataDir, [seedGrokSubscription(userDataDir)]);
  launched = await launchApp({
    userDataDir,
    withMockProvider: true,
    env: { INFINITARY_LIVE_VOICE_GROK_URL: url },
  });
  const app = launched;
  const { page } = app;
  await keepFirstmateOnStandIn(page);

  await test.step("with no model picked, Call opens the row where one is picked, and calls nobody", async () => {
    const call = page.getByRole("button", { name: m.uiCallStart() });
    await focusOn(call);
    await pressKey(call, "Enter");
    const choose = page.locator("[data-live-voice-row]").getByRole("button");
    await expect(choose).toBeFocused();
    expect(standIn?.urls).toEqual([]);
    await pressKey(choose, "Escape");
    await expect(promptInput(page)).toBeVisible();
  });

  const group = await openIntelligence(launched);
  const row = group.locator("[data-live-voice-row]");
  await expect(row).toContainText(m.settingsLiveVoiceOff());

  await test.step("pick Grok Voice through its approval screen and test call", async () => {
    await openModels(app, group);
    await pick(app, group, GROK_VOICE_NAME, "Grok");
    await expect
      .poll(() => savedPick(userDataDir))
      .toEqual({ source: "xai", model: GROK_VOICE_MODEL });
    // The test call opened one session and closed it.
    expect(standIn?.urls).toEqual([`/v1/realtime?model=${GROK_VOICE_MODEL}`]);
    await expect.poll(() => standIn?.closes).toBe(1);
    await group.screenshot({ path: test.info().outputPath("live-voice-group.png") });
  });

  await test.step("⌥⌘C starts a call with echo cancellation and hangs up", async () => {
    await pressKey(page.locator("body"), "Escape");
    await page.evaluate(() => {
      const asked: MediaStreamConstraints[] = [];
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      (window as { callMicrophone?: MediaStreamConstraints[] }).callMicrophone = asked;
      navigator.mediaDevices.getUserMedia = (constraints) => {
        if (constraints) asked.push(constraints);
        return real(constraints);
      };
    });
    await pressWindowKey(app.app, "C", ["meta", "alt"]);

    await expect.poll(() => standIn?.urls.length).toBe(2);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as { callMicrophone?: MediaStreamConstraints[] }).callMicrophone?.[0]?.audio,
        ),
      )
      .toMatchObject({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
    // The fake microphone's sound reaches the voice.
    await expect
      .poll(() => standIn?.received.some((message) => message.type === "input_audio_buffer.append"))
      .toBe(true);

    standIn?.askForWork("Show me the board");
    await expect
      .poll(() => spokenMessages(userDataDir), { timeout: 30_000 })
      .toEqual([{ text: "Show me the board" }]);

    await pressWindowKey(app.app, "C", ["meta", "alt"]);
    await expect.poll(() => standIn?.closes).toBe(2);
  });
});

// INF-13679: "we simply list all the models that are capable of this
// scenario that are made available through their sign-ins".
test("an OpenAI connection's voices are listed, and GPT-Live is picked by keyboard after its test call", async () => {
  standIn = new VoiceStandIn();
  await standIn.start();
  const userDataDir = scratchDir("infinitary-live-voice-openai-");
  // Its one text model is unchecked, and the Models part shows only with a
  // model to use, which the Grok sign-in brings.
  const grok = seedGrokSubscription(userDataDir);
  const { providerId } = seedOpenAiConnection(join(userDataDir, "accounts"), "acct-openai");
  seedAccountRegistry(userDataDir, [
    grok,
    {
      id: "acct-openai",
      providerId,
      kind: "api_key",
      label: "OpenAI",
      enabled: true,
      createdAt: Date.parse("2026-08-01T00:00:00Z"),
    },
  ]);
  launched = await launchApp({
    userDataDir,
    withMockProvider: true,
    env: { INFINITARY_LIVE_VOICE_OPENAI_URL: standIn.openAi },
  });
  const group = await openIntelligence(launched);
  await openModels(launched, group);
  await expect(choiceOf(group, "GPT-Live 1.1", "OpenAI")).toBeVisible();
  await expect(choiceOf(group, "GPT-Realtime-2.1", "OpenAI")).toBeVisible();
  await pick(launched, group, "GPT-Live 1.1", "OpenAI");
  await expect
    .poll(() => savedPick(userDataDir))
    .toEqual({ source: "openai", model: GPT_LIVE_MODEL });
  expect(standIn.urls).toEqual(["/v1/live/sessions"]);
  await expect.poll(() => standIn?.closes).toBe(1);
});

const HEARD = "What is left for today?";
const SAID = "Two cards wait for you.";
const TYPED = "Typed on the call";
const FIRST = "Pick the launch day";
const SECOND = "Name the release";

const card = (id: string, title: string, priority: number): Card => ({
  id,
  author: "firstmate",
  meta: "firstmate",
  priority,
  title,
  body: `<p>${title}, whenever it suits you.</p>`,
  status: "ready",
  createdAt: Date.now(),
  actions: [{ id: "go", label: "Approve", variant: "primary", default: true }],
});

/** Keeps every microphone the window opens, so the journey can ask whether one is still live. */
async function watchMicrophones(page: Page): Promise<void> {
  await page.evaluate(() => {
    const opened: MediaStream[] = [];
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    (window as { openedMicrophones?: MediaStream[] }).openedMicrophones = opened;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await real(constraints);
      opened.push(stream);
      return stream;
    };
  });
}

/** Each microphone the window opened, oldest first: `live` until it is given back. */
const microphones = (page: Page) =>
  page.evaluate(() =>
    ((window as { openedMicrophones?: MediaStream[] }).openedMicrophones ?? []).map(
      (stream) => stream.getTracks()[0]?.readyState,
    ),
  );

/**
 * INF-13692, the look the captain approved for a call: it sits in the
 * message box, its words show as they are heard and said, "the dictation key
 * mutes and unmutes during a call", Escape never ends it, the top bar holds
 * it while a view covers the box, a dropped call says so once under the box,
 * and every hang-up gives the microphone back.
 */
test("a whole call by keys: its words, mute, the card in front, the top bar and a dropped call", async () => {
  test.setTimeout(180_000);
  standIn = new VoiceStandIn();
  const voice = standIn;
  const url = await voice.start();
  const userDataDir = scratchDir("infinitary-call-look-");
  seedAccountRegistry(userDataDir, [seedGrokSubscription(userDataDir)]);
  const db = openDatabase(userDataDir);
  try {
    new SettingsStore(db).setLiveVoice({
      version: 1,
      pick: { source: "xai", model: GROK_VOICE_MODEL },
      approvals: { xai: LIVE_VOICE_APPROVAL_VERSION },
    });
    const cards = new CardStore(db);
    cards.upsert(card("card-first", FIRST, 30));
    cards.upsert(card("card-second", SECOND, 20));
  } finally {
    db.close();
  }
  launched = await launchApp({
    userDataDir,
    withMockProvider: true,
    scenarios: [callAnswer],
    env: { INFINITARY_LIVE_VOICE_GROK_URL: url },
  });
  const { app, page, mockProvider } = launched;
  await keepFirstmateOnStandIn(page);
  await voiceSettled(page);
  await watchMicrophones(page);
  const box = page.locator("[data-prompt-dock]");
  const call = box.getByRole("button", { name: m.uiCallStart() });
  const row = box.locator("[data-call-row]");
  const mute = row.locator("[data-call-mute]");
  const chip = page.locator("[data-call-chip]");
  const picture = (name: string) => page.screenshot({ path: test.info().outputPath(name) });

  const pieces = () =>
    voice.received.filter((message) => message.type === "input_audio_buffer.append").length;
  /** Whether speech still goes out, judged over more time than one piece holds. */
  const sending = async () => {
    const before = pieces();
    await holdPastTheHold(page);
    return pieces() > before;
  };

  await test.step("the Call button starts a call that knows the card in front, and follows it", async () => {
    await expect(shownCard(page, FIRST)).toBeVisible();
    await focusOn(call);
    await pressKey(call, "Enter");
    await expect(row).toHaveAttribute("data-call-row", "live");
    await expect(row.locator("[data-call-timer]")).toHaveText(/^\d+:\d\d$/);
    await expect(promptInput(page)).toBeFocused();
    await expect.poll(() => voice.instructions()).toContain(FIRST);
    await expect.poll(sending).toBe(true);
    await runFromSearch(app, page, "cards.next");
    await expect(shownCard(page, SECOND)).toBeVisible();
    await expect.poll(() => voice.instructions()).toContain(SECOND);
    expect(voice.instructions()).not.toContain(FIRST);
  });

  await test.step("words show as heard and said, and the spoken request takes their place with its mark", async () => {
    voice.hears(HEARD);
    await expect(bubbleWords(yourBubble(page))).toHaveText(HEARD);
    voice.say(SAID);
    await expect(bubbleWords(mateBubble(page))).toHaveText(SAID);
    await picture("call-words.png");

    voice.hears(`${CALL_REQUEST}, please.`);
    voice.askForWork(CALL_REQUEST);
    await expect(bubbleWords(yourBubble(page))).toHaveText(CALL_REQUEST);
    await expect(yourBubble(page).getByRole("img", { name: m.uiCallSpoken() })).toBeVisible();
    await expect(row.locator("[data-call-wave]")).toHaveAttribute("data-call-wave", "working");
    await expect.poll(() => mockProvider?.heldThreadAnswers(), { timeout: 45_000 }).toBe(1);
    await picture("call-working.png");
  });

  await test.step("the answer's card is the one the voice knows, and the box still takes typing", async () => {
    mockProvider?.releaseThreadAnswer();
    await expect(bubbleWords(mateBubble(page))).toHaveText(CALL_ANSWER_REPLY, { timeout: 45_000 });
    // A new card waits behind the shown one, and the voice knows it only once it is in front.
    await runFromSearch(app, page, "cards.next");
    await expect(shownCard(page, CALL_ANSWER_TITLE)).toBeVisible();
    await expect.poll(() => voice.instructions()).toContain(CALL_ANSWER_TITLE);
    await expect(row.locator("[data-call-wave]")).toHaveAttribute("data-call-wave", "talking");
    await typeInto(promptInput(page), TYPED);
    await pressKey(promptInput(page), "Enter");
    await expect(bubbleWords(yourBubble(page))).toHaveText(TYPED);
    await expect(yourBubble(page).getByRole("img", { name: m.uiCallSpoken() })).toHaveCount(0);
  });

  await test.step("mute stops the captain's voice; the dictation key mutes, and opens a muted microphone only while held", async () => {
    await page.keyboard.press(DICTATION_KEY);
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await expect.poll(sending).toBe(false);
    await picture("call-muted.png");

    await page.keyboard.down(DICTATION_KEY);
    await expect.poll(sending).toBe(true);
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.up(DICTATION_KEY);
    await expect.poll(sending).toBe(false);

    await page.keyboard.press(DICTATION_KEY);
    await expect(mute).toHaveAttribute("aria-pressed", "false");
    await focusOn(mute);
    await pressKey(mute, "Enter");
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await runFromSearch(app, page, "call.mute");
    await expect(mute).toHaveAttribute("aria-pressed", "false");
    await expect.poll(sending).toBe(true);
  });

  await test.step("the top bar holds the call while a view covers the box, and Escape never ends it", async () => {
    await expect(chip).toHaveCount(0);
    await pressWindowKey(app, ",", ["meta"]);
    await expect(chip).toHaveAttribute("data-call-chip", "live");
    const chipMute = chip.locator("[data-call-mute]");
    await focusOn(chipMute);
    await pressKey(chipMute, "Enter");
    await expect(chipMute).toHaveAttribute("aria-pressed", "true");
    await picture("call-settings.png");
    await pressKey(chipMute, "Escape");
    await expect(chip).toHaveCount(0);
    await expect(mute).toHaveAttribute("aria-pressed", "true");
    await runFromSearch(app, page, "call.mute");

    await runFromSearch(app, page, "cards.maximize");
    await expect(chip).toBeVisible();
    await picture("call-maximized.png");
    await page.keyboard.press("Escape");
    await expect(chip).toHaveCount(0);
    await focusOn(promptInput(page));
    await pressKey(promptInput(page), "Escape");
    await expect(row).toHaveAttribute("data-call-row", "live");
  });

  await test.step("a dropped call gives the microphone back and says so once, and Call again calls", async () => {
    voice.hangUp();
    const notice = page.locator('[data-call-notice="dropped"]');
    await expect(notice).toContainText(m.shellCallDropped());
    await expect(row).toHaveCount(0);
    await expect.poll(() => microphones(page)).toEqual(["ended"]);
    await picture("call-dropped.png");
    const again = notice.getByRole("button", { name: m.shellCallAgain() });
    await focusOn(again);
    await pressKey(again, "Enter");
    await expect(row).toHaveAttribute("data-call-row", "live");
    await expect(notice).toHaveCount(0);
    expect(await microphones(page)).toEqual(["ended", "live"]);
  });

  await test.step("End hangs up, gives the microphone back and leaves the keyboard in the box", async () => {
    const end = row.locator("[data-call-end]");
    await focusOn(end);
    await pressKey(end, "Enter");
    await expect(row).toHaveCount(0);
    await expect(promptInput(page)).toBeFocused();
    await expect.poll(() => microphones(page)).toEqual(["ended", "ended"]);
    await expect.poll(() => voice.closes).toBe(2);
    await expect(page.locator("[data-call-notice]")).toHaveCount(0);
  });

  await test.step("the conversation keeps the mark on what was spoken", async () => {
    await runFromSearch(app, page, "firstmate.reply");
    await expect(conversation(page).getByRole("img", { name: m.uiCallSpoken() })).toHaveCount(1);
  });
});

/**
 * The captain, on the finished look: "let's gate this to alpha builds for
 * now. i need to dogfood for a day or two before making it publicly
 * available". The emulated installed build reports the version the launcher
 * stamps, the fact the gate reads. No model is picked, so a call the gate let
 * through would open Settings and reach no provider.
 */
for (const { version, offered } of [
  { version: "0.1.30", offered: false },
  { version: "0.1.31-alpha.4", offered: true },
])
  test(`an installed ${offered ? "alpha offers" : "stable build offers no"} calls`, async () => {
    const userDataDir = scratchDir("infinitary-call-gate-");
    // Settings draws its Models card for a pin kept from before every choice was automatic, with no
    // sign-in: an installed build would ask a seeded one's real provider for its allowance.
    const db = openDatabase(userDataDir);
    db.prepare("INSERT INTO settings (key, value) VALUES ('routing', ?)").run(
      JSON.stringify({
        dynamicRouting: true,
        pins: [],
        dormantPins: [{ provider: "xai", id: "alternate" }],
      }),
    );
    db.close();
    launched = await launchApp({ userDataDir, withMockProvider: true, packaged: true, version });
    const { app, page } = launched;
    const count = offered ? 1 : 0;
    const search = commandSearch(page);
    const liveVoice = page.locator('[data-slot-group="live-voice"]');
    await expect
      .poll(() => page.evaluate(() => window.infinitary.voice.callShown()))
      .toEqual({ shown: offered });
    await expect(promptInput(page)).toBeVisible();

    await test.step("the message box and its key", async () => {
      await expect(page.getByRole("button", { name: m.uiCallStart() })).toHaveCount(count);
      await pressWindowKey(app, "C", ["meta", "alt"]);
      if (offered) await expect(liveVoice).toBeVisible();
      // Asked directly, past every surface: only a build that offers calls gets as far as the picked
      // model. Its answer also comes after the answer to any call the key started.
      expect(await page.evaluate(() => window.infinitary.voice.callStart({}))).toEqual({
        started: false,
        reason: offered ? "no-model" : "failed",
      });
      // Command search opens over whatever the key did, so that is drawn by now.
      await pressWindowKey(app, "k", ["meta"]);
      await expect(search.dialog).toBeVisible();
      await expect(page.locator("[data-settings-tabs]")).toHaveCount(count);
      await expect(page.locator("[data-call-notice]")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("after-call-key.png") });
    });

    await test.step("command search", async () => {
      await typeInto(search.field, "conversation");
      await expect(search.row("firstmate.reply")).toBeVisible();
      await search.field.fill("voice");
      await expect(search.row("firstmate.reply")).toHaveCount(0);
      await expect(search.row("call.toggle")).toHaveCount(count);
      await expect(search.row("call.mute")).toHaveCount(count);
      await page.screenshot({ path: test.info().outputPath("command-search.png") });
      await pressKey(search.field, "Escape");
      await expect(search.dialog).toHaveCount(0);
    });

    await test.step("Settings: Keyboard and Intelligence", async () => {
      await runFromSearch(app, page, "settings.keyboard");
      await expect(page.locator('[data-keyboard-command="firstmate.reply"]')).toBeVisible();
      await expect(page.locator('[data-keyboard-command="call.toggle"]')).toHaveCount(count);
      const tab = page.locator('[role="tab"][id$="-tab-subscriptions"]');
      await focusOn(tab);
      await pressKey(tab, "Enter");
      await expect(page.locator("[data-decision-row]").first()).toBeVisible();
      await expect(liveVoice).toHaveCount(count);
      await page.screenshot({ path: test.info().outputPath("intelligence.png") });
    });
  });
