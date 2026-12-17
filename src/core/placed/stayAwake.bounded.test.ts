import type { AwakePower, AwakeRule, AwakeSay } from "@shared/awake";
import { describe, expect, it } from "vitest";
import { AwakeHold, type AwakePort } from "./stayAwake";

/**
 * Formal verification, bounded check (INF-14680, from INF-14670's approved
 * plan): the hold is on exactly while allowed work runs on the computer.
 * Allowed means the computer offers a way to hold, the app has not quit, and
 * the rule keeps it awake on the power it reads now: keep says yes, sleep
 * says no, and usual says yes only plugged in (the captain's chosen default).
 *
 * Every sequence of up to 5 events, from the list below, runs on the real
 * `AwakeHold` with a stand-in system, after every step comparing the number of
 * holds the system has granted with the answer worked out here from the
 * events alone.
 *
 * Its scope is the hold controller alone: work is one on/off input here.
 * `homeAwake.bounded.test.ts` holds what turns that input on and off at the
 * home, and `sessionHost.awake.bounded.test.ts` on a computer that runs work.
 */
const SAYS: readonly AwakeSay[] = ["keep", "sleep", "usual"];

type Event =
  | { kind: "work"; on: boolean }
  | { kind: "rule"; rule: AwakeRule }
  | { kind: "power"; to: AwakePower }
  | { kind: "refuse"; on: boolean }
  | { kind: "quit" };

const EVENTS: readonly Event[] = [
  { kind: "work", on: true },
  { kind: "work", on: false },
  ...SAYS.flatMap((plugged) =>
    (["keep", "sleep"] as const).map(
      (battery): Event => ({ kind: "rule", rule: { plugged, battery } }),
    ),
  ),
  { kind: "rule", rule: { plugged: "usual", battery: "usual" } },
  { kind: "power", to: "battery" },
  { kind: "power", to: "plugged" },
  { kind: "refuse", on: true },
  { kind: "quit" },
];
const BOUND = 5;

class System implements AwakePort {
  powerNow: AwakePower = "plugged";
  refuses = false;
  granted = 0;
  private listener: (() => void) | undefined;
  constructor(private readonly offered: boolean) {}
  can = () => this.offered;
  start = () => {
    if (this.refuses) return false;
    this.granted += 1;
    return true;
  };
  stop = () => {
    this.granted -= 1;
  };
  power = () => this.powerNow;
  onPower = (listener: () => void) => {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  };
  setPower(to: AwakePower) {
    this.powerNow = to;
    this.listener?.();
  }
}

/** The rule in plain terms, from the events alone. */
function allowed(facts: {
  offered: boolean;
  working: boolean;
  quit: boolean;
  say: AwakeSay;
  power: AwakePower;
}): boolean {
  if (!facts.offered || !facts.working || facts.quit) return false;
  if (facts.say === "keep") return true;
  if (facts.say === "sleep") return false;
  return facts.power === "plugged";
}

function* sequences(length: number): Generator<Event[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const shorter of sequences(length - 1))
    for (const event of EVENTS) yield [...shorter, event];
}

describe("the hold is on exactly while allowed work runs there", () => {
  for (const offered of [true, false]) {
    it(`holds once at most and only when allowed, in every order of ${BOUND} events (${offered ? "a way to hold" : "no way to hold"})`, () => {
      let cases = 0;
      let broken: string | undefined;
      for (const events of sequences(BOUND)) {
        cases += 1;
        const system = new System(offered);
        const hold = new AwakeHold(system);
        let working = false;
        let quit = false;
        let rule: AwakeRule = { plugged: "usual", battery: "usual" };
        // Once refused, the hold may stay off until the next event that moves it.
        let refused = false;
        events.forEach((event, step) => {
          const before = system.granted;
          switch (event.kind) {
            case "work":
              working = event.on;
              hold.setWorking(event.on);
              break;
            case "rule":
              rule = event.rule;
              hold.setRule(event.rule);
              break;
            case "power":
              system.setPower(event.to);
              break;
            case "refuse":
              system.refuses = event.on;
              refused = event.on;
              break;
            case "quit":
              quit = true;
              hold.dispose();
              break;
          }
          const want = allowed({
            offered,
            working,
            quit,
            say: rule[system.powerNow],
            power: system.powerNow,
          });
          // A refusing system may leave an allowed hold off; a hold it already granted stays.
          const fine =
            system.granted >= 0 &&
            system.granted <= 1 &&
            hold.held() === (system.granted === 1) &&
            (want
              ? system.granted === 1 || (refused && system.granted >= Math.min(before, 1))
              : system.granted === 0);
          if (!fine && !broken)
            broken = `${JSON.stringify(events.slice(0, step + 1))}: granted ${system.granted}, allowed ${want}`;
        });
      }
      expect(broken).toBeUndefined();
      expect(cases).toBe(EVENTS.length ** BOUND);
    });
  }
});
