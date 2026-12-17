import type { DeviceView } from "@shared/devices";
import type { InvokeResponse } from "@shared/ipc";
import { expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { crewPlaneCounts, crewSummary } from "./crew";
import { seededHome, subscribed } from "./freshHome";
import { openWindow } from "./window";

/**
 * A crewmate drawn on the stage under a rail's empty space, above a collapsed
 * panel header, opens its summary on hover and its task on a press, like any
 * other crewmate: only the rail's panels take the pointer (docs/crew-orbits.md,
 * "Multiple work computers"). Seen with two paired work computers in a 1280
 * by 800 window, where the outer crew of both wings ring under the rails.
 *
 * Data: six idle crew on this computer and twelve on each of two paired
 * work computers in reach, seeded through the core's own task store. The
 * Activity panel's collapsed header is the one at a rail's foot: it starts on
 * the left rail, and the core's push of the layout a person's drag writes
 * moves it to the right rail. (Tasks says it is present from its own frame's
 * code, which a page leaves empty, so it never shows here.)
 * Reduced motion holds every ring still from measurement through the press.
 * Completion: the formation's inspection, the open summary and the open record.
 * Platform prerequisites: none.
 * Shared resources: none beyond the page this file draws its one window in.
 */

const WINDOW = { width: 1280, height: 800 };
const peer = (id: string, name: string, pairedAt: number): DeviceView => ({
  id,
  kind: "work",
  name,
  pairedAt,
  onThisMac: false,
  inReach: true,
  seenAt: pairedAt + 100_000,
  tasks: 12,
  runs: [],
});
const PEERS = [
  peer("mini", "Mac mini", 1_700_000_000_000),
  peer("tower", "Linux tower", 1_700_000_001_000),
];

type Side = "left" | "right";

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const inspecting = () =>
  document.querySelector("[data-crew-formation]")?.getAttribute("data-crew-inspecting") ?? null;
const record = () =>
  document.querySelector("[data-task-record]")?.getAttribute("data-task-record") ?? null;
const footHeader = (side: Side) =>
  document.querySelector<HTMLElement>(
    `[data-rail="${side}"] > [data-side-panel="activity"][data-side-panel-collapsed]`,
  );

/**
 * A crewmate whose own target's centre lies inside the rail's column and
 * above its collapsed header, where nothing of the rail is drawn. The target
 * is the crewmate's label, which the crew labels' default shows, or its glyph
 * target where its cluster shows no label; pointing at either points at the
 * crewmate (docs/crew-orbits.md, "Crew labels").
 */
function crewmateUnderRail(side: Side): { id: string; x: number; y: number } | null {
  const rail = document.querySelector(`[data-rail="${side}"]`)?.getBoundingClientRect();
  const header = footHeader(side)?.getBoundingClientRect();
  if (!rail || !header || rail.width === 0) return null;
  for (const target of document.querySelectorAll<HTMLElement>("[data-crew-model-name]")) {
    if (target.hidden) continue;
    const box = target.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    const id = target.dataset.crewModelName;
    if (id && x > rail.left && x < rail.right && y > rail.top && y < header.top)
      return { id, x, y };
  }
  return null;
}

async function hoverThenPress(side: Side): Promise<void> {
  await expect
    .poll(() => footHeader(side) !== null, {
      message: `the ${side} rail never showed the collapsed Activity header at its foot`,
      timeout: 30_000,
    })
    .toBe(true);
  let under: ReturnType<typeof crewmateUnderRail> = null;
  await expect
    .poll(
      () => {
        under = crewmateUnderRail(side);
        return under !== null;
      },
      { message: `no crewmate is drawn under the ${side} rail's empty space`, timeout: 30_000 },
    )
    .toBe(true);
  if (!under) throw new Error(`lost the crewmate under the ${side} rail`);
  const { id, x, y } = under;

  await userEvent.hover(document.documentElement, { position: { x, y }, force: true });
  await nextFrame();
  expect(inspecting(), `hovering reads the crewmate under the ${side} rail`).toBe(id);
  await expect
    .poll(() => crewSummary()?.getAttribute("data-crew-summary") ?? null, {
      message: `the summary of the crewmate under the ${side} rail never opened`,
    })
    .toBe(id);

  await userEvent.click(document.documentElement, { position: { x, y }, force: true });
  await expect
    .poll(record, { message: `a press on the crewmate under the ${side} rail never opened it` })
    .toBe(id);
}

test("a crewmate under either rail's empty space opens its summary on hover and its task on a press", async () => {
  await commands.emulateReducedMotion("reduce");
  await page.viewport(WINDOW.width, WINDOW.height);
  const home = subscribed(await seededHome({ peers: PEERS.map((device) => device.id) }));
  const bridge = fakeBridge(home);
  bridge.answer("inf:devices:list", () => PEERS);
  await openWindow(bridge);
  await crewPlaneCounts();
  for (const { id, name } of PEERS)
    await expect
      .poll(() => document.querySelector(`[data-computer-cluster="${id}"]`) !== null, {
        message: `the ${name}'s cluster was never drawn`,
        timeout: 30_000,
      })
      .toBe(true);

  await hoverThenPress("left");
  const hide = document.querySelector<HTMLButtonElement>(
    '[data-task-record] [data-key-command="cards.minimize"]',
  );
  if (!hide) throw new Error("the task record has no Hide button");
  await userEvent.click(hide);
  await expect.poll(record).toBeNull();

  const preferences = home["inf:shell:preferences"] as InvokeResponse<"inf:shell:preferences">;
  bridge.push("inf:shell:preferences", {
    ...preferences,
    layout: {
      ...preferences.layout,
      arrangement: { left: { top: [], bottom: [] }, right: { top: [], bottom: ["activity"] } },
    },
  });
  await hoverThenPress("right");
}, 120_000);
