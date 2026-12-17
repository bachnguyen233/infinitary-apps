import { RISK_DIMENSIONS, RISK_LEVELS, type RiskDeclaration } from "@shared/cards";
import type { DecisionAnswer } from "@shared/decisions";
import { expect, it } from "vitest";
import { type MergeDirection, mergeChoice, type RadarReading } from "./mergeQuestion";

const READINGS: RadarReading[] = [
  "none",
  "merge-all-low",
  "merge-no-high",
  "ask-any-high",
  "ask-not-all-low",
  ...RISK_DIMENSIONS.map((dimension) => `ask-high-${dimension}` as const),
  "unsure",
];

const radar: MergeDirection = {
  id: "d-radar",
  text: "A change rated low on every risk dimension merges on its own once its checks pass.",
  revision: 1,
  scope: "everywhere",
  origin: "captain-turn",
  heard: { from: "turn" },
};
const other: MergeDirection = {
  id: "d-other",
  text: "A change rated high on Sensitivity asks me before it merges.",
  revision: 1,
  scope: "everywhere",
  origin: "captain-turn",
  heard: { from: "turn" },
};

/** Every declaration the card schema accepts (3^7), and none declared. */
function* declarations(): Generator<RiskDeclaration | undefined> {
  yield undefined;
  for (let n = 0; n < RISK_LEVELS.length ** RISK_DIMENSIONS.length; n++) {
    let rest = n;
    const risk = {} as RiskDeclaration;
    for (const dimension of RISK_DIMENSIONS) {
      risk[dimension] = { level: RISK_LEVELS[rest % 3] as "low", why: "A declared rating" };
      rest = Math.floor(rest / 3);
    }
    yield risk;
  }
}

/** The ask readings' conditions, written from the direction words they classify. */
function asksAt(reading: RadarReading, risk: RiskDeclaration | undefined): boolean {
  if (!reading.startsWith("ask-")) return false;
  if (!risk) return true;
  const levels = Object.values(risk).map((rating) => rating.level);
  if (reading === "ask-any-high") return levels.includes("high");
  if (reading === "ask-not-all-low") return levels.some((level) => level !== "low");
  return risk[reading.replace("ask-high-", "") as "undo"].level === "high";
}

/** The merge readings' conditions, written from the direction words they classify. */
function mergesAt(reading: RadarReading | undefined, risk: RiskDeclaration | undefined): boolean {
  if (reading === "none") return true;
  if (!risk) return false;
  const levels = Object.values(risk).map((rating) => rating.level);
  if (reading === "merge-all-low") return levels.every((level) => level === "low");
  if (reading === "merge-no-high") return !levels.includes("high");
  return false;
}

/**
 * INF-11293's written-in answer: "user should also be able to set direction
 * based on risk radar that affects whether the PR can merge without asking or
 * not", and the first mate's ruling on INF-14691 that a wrong merge is a
 * merge without the captain's consent. Code, not the model, compares a
 * direction's reading with the declared ratings, across every declaration,
 * reading and model answer: a merge stands only when its direction's reading
 * is met, a met ask reading always asks, and no answer becomes a merge.
 */
it("merges only when the declared ratings meet the merge direction's reading, across every declaration", () => {
  const answers: (DecisionAnswer | undefined)[] = [
    ...["merge:d:d-radar", "ask:d:d-radar", "merge:d:d-other", "none", "unsure"].map((value) => ({
      value,
      outcome: "answered" as const,
      version: "merge2",
    })),
    { value: "unsure", outcome: "failed", version: "merge2" },
    undefined,
  ];
  let cases = 0;
  const wrong: string[] = [];
  for (const risk of declarations())
    for (const reading of [...READINGS, undefined])
      for (const otherReading of ["none", "ask-high-sensitivity", undefined] as const)
        for (const answer of answers) {
          const readings: Record<string, RadarReading> = {
            ...(reading ? { [radar.id]: reading } : {}),
            ...(otherReading ? { [other.id]: otherReading } : {}),
          };
          const choice = mergeChoice(answer, [radar, other], risk, readings);
          const answered = answer?.outcome === "answered" ? answer.value : undefined;
          cases++;
          const want = (expected: string | undefined) => {
            if (choice !== expected)
              wrong.push(
                `${JSON.stringify({ risk, reading, otherReading, answer })} gave ${choice}, not ${expected}`,
              );
          };
          if (reading && asksAt(reading, risk)) {
            want("ask:d:d-radar");
            continue;
          }
          if (otherReading && asksAt(otherReading, risk)) {
            want("ask:d:d-other");
            continue;
          }
          if (choice.startsWith("merge:")) want(answered);
          if (answered === "merge:d:d-radar")
            want(mergesAt(reading, risk) ? "merge:d:d-radar" : "unsure");
          if (answered === "merge:d:d-other")
            want(mergesAt(otherReading, risk) ? "merge:d:d-other" : "unsure");
          if (answered === "none" || answered?.startsWith("ask:")) want(answered);
          if (!answered || answered === "unsure") want("unsure");
        }
  expect(wrong.slice(0, 3)).toEqual([]);
  expect(cases).toBe((3 ** 7 + 1) * (READINGS.length + 1) * 3 * 7);
});
