import type { Rigor } from "@shared/rigor";
import { expect, it } from "vitest";
import { reviewCarefullyOffered } from "./crewmateCards";

/**
 * The rule, from INF-562 and INF-11293's plan: a pull request's merge card
 * offers Review carefully below Careful wherever the captain's own click
 * merges it - autonomy off, or a card whose merge declares asks_first
 * because a standing direction left that merge to them - and nowhere else.
 * Bounded check: every autonomy, care and asks_first, unknown policies
 * included.
 */
it("offers Review carefully below Careful exactly where the captain's click merges", () => {
  const offered: string[] = [];
  for (const autonomy of [undefined, false, true])
    for (const rigor of [undefined, "quick", "standard", "reviewed"] as (Rigor | undefined)[])
      for (const asksFirst of [false, true])
        if (reviewCarefullyOffered({ autonomy, rigor, asksFirst }))
          offered.push(`${autonomy} ${rigor} ${asksFirst}`);
  expect(offered.sort()).toEqual([
    "false quick false",
    "false quick true",
    "false standard false",
    "false standard true",
    "true quick true",
    "true standard true",
  ]);
});
