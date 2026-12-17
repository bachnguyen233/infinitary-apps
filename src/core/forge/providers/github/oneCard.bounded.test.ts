/**
 * Bounded check of rule R2 of INF-8232's plan for one consent model, part 3:
 * "a write github_write holds gets the same answer through github_write and
 * through the integrations call". A shipping task's write on its own project
 * is not held, so github_write sends it at once while the integrations call
 * asks, and no integration write gains a path that sends without a click
 * (docs/forge.md, "One tool rule and one approval card"). A yes the crewmate
 * names in words is github_write's own (R5, cover.bounded.test.ts).
 *
 * Every crewmate kind that writes (a shipping task, a task with no project,
 * an answer task, a side-effect task) times both targets (its own project,
 * another repository) times each typed yes the captain may hold (none, the
 * Settings rule, Allow for this task, Always allow here) drives the real
 * gateway and integrations service over the GitHub stand-in, and compares
 * what reached GitHub and which approval cards went up. Part 6 adds the
 * crew's mode (the captain's pick: "the mode works inside the one check;
 * one card per write"), so R2 holds in every mode: Full access, Ask first,
 * and Automatic review with a reviewer that allows or blocks.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "../../../../../tests/helpers/githubGatewayHarness";
import { oneCard } from "../../../../../tests/helpers/oneCardGateway";

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const REASON = "Tell the reporter the meter fix is in.";
const CALLERS = ["task-1", "task-2", "task-3", "task-side-effect"] as const;
const TARGETS = {
  own: { method: "POST", path: "/repos/octo/meter/issues/1/comments", body: '{"body":"Fixed."}' },
  other: { method: "POST", path: "/repos/acme/site/issues", body: '{"title":"meter"}' },
} as const;
const HELD = ["none", "rule", "task", "place"] as const;
/** The crew's mode, and under Automatic review the reviewer's answer. */
const MODES = [
  { mode: "full" },
  { mode: "ask" },
  { mode: "auto", verdict: "allow" },
  { mode: "auto", verdict: "block-data" },
] as const;

type Outcome = "sent" | "asked" | "refused";

describe("R2: one answer through github_write and the integrations call", () => {
  it("gives every kept write the same answer through both tools, under each typed yes and crew's mode", async () => {
    let cases = 0;
    for (const caller of CALLERS)
      for (const [target, input] of Object.entries(TARGETS))
        for (const held of HELD)
          for (const crew of MODES) {
            const label = JSON.stringify({ caller, target, held, crew });
            const world = await oneCard();
            const { integrations, presented, seen, asksOf, writeAs } = world;
            const call = () =>
              integrations.forTask(caller).call("GitHub", "write", input, undefined, REASON);
            if (held === "rule") {
              const row = integrations.view().integrations[0];
              integrations.setRule(row?.id ?? "", "write", true, row?.runsRevision);
            } else if (held !== "none") {
              await call();
              const ask = asksOf(caller).at(-1);
              expect(ask?.always, label).toBe("place");
              const choice = held === "task" ? "task" : "always";
              expect(
                await integrations.sendAsk(caller, ask?.id ?? "", choice),
                label,
              ).toMatchObject({
                ok: true,
              });
            }
            // The captain's yeses were kept under Full access; the mode applies to the writes after.
            world.setMode(crew.mode);
            if ("verdict" in crew) world.setVerdict(crew.verdict);
            const reviewed: number[] = [];
            const outcome = async (run: () => Promise<{ text: string }>): Promise<Outcome> => {
              const sent = seen.length;
              const cards = presented.length;
              const reviews = world.reviews.length;
              const answer = await run();
              reviewed.push(world.reviews.length - reviews);
              if (presented.length > cards) return "asked";
              if (seen.length > sent && !answer.text.startsWith("Refused")) return "sent";
              return "refused";
            };
            const viaTool = await outcome(() => writeAs(caller).run({ ...input, reason: REASON }));
            const viaCall = await outcome(call);
            cases++;
            if (caller === "task-1" && target === "own") {
              // The shipping task's own write is not kept: github_write sends it at once.
              expect(viaTool, label).toBe("sent");
              continue;
            }
            // Worked out from the plan: a kept write goes on any typed yes that covers it, else asks;
            // under Ask first or a reviewer's block it asks whatever yes is held.
            const modeKeeps =
              crew.mode === "ask" || ("verdict" in crew && crew.verdict !== "allow");
            const expected: Outcome = held === "none" || modeKeeps ? "asked" : "sent";
            expect([viaTool, viaCall], label).toEqual([expected, expected]);
            // Under Automatic review the reviewer reads each tool's write once; in other modes never.
            expect(reviewed, label).toEqual(crew.mode === "auto" ? [1, 1] : [0, 0]);
            if (expected === "asked") {
              // Under Ask first both cards offer Only this time alone.
              const once = presented.slice(-2).map((ask) => ask.once === true);
              expect(once, label).toEqual(crew.mode === "ask" ? [true, true] : [false, false]);
            }
          }
    expect(cases).toBe(4 * 2 * 4 * 4);
  });
});
