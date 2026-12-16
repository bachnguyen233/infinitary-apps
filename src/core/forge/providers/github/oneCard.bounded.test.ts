/**
 * Bounded check of rule R2 of INF-8232's plan for one consent model, part 3,
 * as the captain narrowed it in review: "a write github_write holds for the
 * captain gets the same answer through github_write and through the
 * integrations call". A shipping task's write on its own project is not
 * held, so github_write sends it at once while the integrations call asks;
 * the captain chose to keep that rather than add a no-click path for
 * integration writes. A yes the crewmate names in words is github_write's
 * own (R5, cover.bounded.test.ts).
 *
 * Every crewmate kind that writes (a shipping task, a task with no project,
 * an answer task, a side-effect task) times both targets (its own project,
 * another repository) times each typed yes the captain may hold (none, the
 * Settings rule, Allow for this task, Always allow here) drives the real
 * gateway and integrations service over the GitHub stand-in, and compares
 * what reached GitHub and which approval cards went up.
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

type Outcome = "sent" | "asked" | "refused";

describe("R2: one answer through github_write and the integrations call", () => {
  it("gives every kept write the same answer through both tools, under each typed yes", async () => {
    let cases = 0;
    for (const caller of CALLERS)
      for (const [target, input] of Object.entries(TARGETS))
        for (const held of HELD) {
          const label = JSON.stringify({ caller, target, held });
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
            expect(await integrations.sendAsk(caller, ask?.id ?? "", choice), label).toMatchObject({
              ok: true,
            });
          }
          const outcome = async (run: () => Promise<{ text: string }>): Promise<Outcome> => {
            const sent = seen.length;
            const cards = presented.length;
            const answer = await run();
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
          // Worked out from the plan: a kept write goes on any typed yes that covers it, else asks.
          const expected: Outcome = held === "none" ? "asked" : "sent";
          expect([viaTool, viaCall], label).toEqual([expected, expected]);
        }
    expect(cases).toBe(4 * 2 * 4);
  });
});
