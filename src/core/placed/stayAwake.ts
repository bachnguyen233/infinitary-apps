import {
  AWAKE_ORDER,
  type AwakeLine,
  type AwakePower,
  type AwakeReading,
  type AwakeRule,
  awakeKeeps,
  awakeLineOf,
  awakeOrders,
  USUAL_AWAKE_RULE,
} from "@shared/awake";

/**
 * One computer's own way to keep itself from idle sleep: Electron's
 * `powerSaveBlocker` on a Mac or a Windows PC, the desktop's own block or
 * `systemd-inhibit` on Linux (`src/main/awakeHold.ts`). A test hands a stand-in.
 */
export type AwakePort = {
  /** Whether this computer offers a way to hold at all; false keeps every start off. */
  can(): boolean;
  /** Takes the hold; false when the system refused it, which the next event tries again. */
  start(): boolean;
  stop(): void;
  power(): AwakePower;
  /** Hears the power source change; answers how to stop hearing it. */
  onPower(listener: () => void): () => void;
};

/**
 * Whether the hold should be on: work runs here, the computer can hold, and
 * the rule keeps it awake on the power it reads now. Nothing else decides it.
 */
export function awakeHolds(facts: {
  working: boolean;
  disposed: boolean;
  can: boolean;
  rule: AwakeRule;
  power: AwakePower;
}): boolean {
  return !facts.disposed && facts.working && facts.can && awakeKeeps(facts.rule, facts.power);
}

/**
 * The hold on one computer (docs/helper.md, "Staying awake while it works"):
 * on exactly while allowed work runs here. Work, the rule and the power
 * source each move it, and `dispose` at quit lets it go for good. A system
 * that refuses the hold leaves it off until the next event.
 */
export class AwakeHold {
  private working = false;
  private rule: AwakeRule = USUAL_AWAKE_RULE;
  private holding = false;
  private disposed = false;
  private readonly stopHearing: () => void;

  constructor(
    private readonly port: AwakePort,
    private readonly changed: () => void = () => {},
  ) {
    this.stopHearing = port.onPower(() => {
      this.settle();
      this.changed();
    });
  }

  setWorking(working: boolean): void {
    if (this.working === working) return;
    this.working = working;
    this.settle();
  }

  setRule(rule: AwakeRule): void {
    this.rule = rule;
    this.settle();
    this.changed();
  }

  held(): boolean {
    return this.holding;
  }

  reading(): AwakeReading {
    return { power: this.port.power(), can: this.port.can() };
  }

  line(): AwakeLine {
    const { power, can } = this.reading();
    return awakeLineOf(this.rule, power, can);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHearing();
    this.settle();
  }

  private settle(): void {
    const want = awakeHolds({
      working: this.working,
      disposed: this.disposed,
      can: this.port.can(),
      rule: this.rule,
      power: this.port.power(),
    });
    if (want && !this.holding) this.holding = this.port.start();
    else if (!want && this.holding) {
      this.holding = false;
      this.port.stop();
    }
  }
}

/**
 * A computer that runs work answers its home's awake order: its work follows
 * the rule from now on, and the home reads back its power and whether it can
 * hold. Work mode with no way to hold at all, such as a test, says it cannot.
 */
export function answerAwakeOrder(hold: AwakeHold | undefined, args: unknown): AwakeReading {
  const [rule] = awakeOrders[AWAKE_ORDER].request.parse(args);
  if (!hold) return { power: "plugged", can: false };
  hold.setRule(rule);
  return hold.reading();
}
