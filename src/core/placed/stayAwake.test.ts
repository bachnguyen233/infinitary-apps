import type { AwakePower } from "@shared/awake";
import { describe, expect, it } from "vitest";
import { AwakeHold, type AwakePort, answerAwakeOrder } from "./stayAwake";

/**
 * INF-14680 (from INF-14670's approved plan): while crew work runs on a
 * computer the app keeps it from idle sleep, by default only while it is
 * plugged in, and lets it go when the last work ends and at quit.
 */
class StandInPort implements AwakePort {
  powerNow: AwakePower = "plugged";
  refuses = false;
  holds = 0;
  starts = 0;
  private readonly listeners = new Set<() => void>();
  constructor(private readonly offered = true) {}
  can = () => this.offered;
  start = () => {
    this.starts += 1;
    if (this.refuses) return false;
    this.holds += 1;
    return true;
  };
  stop = () => {
    this.holds -= 1;
  };
  power = () => this.powerNow;
  onPower = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  unplug(power: AwakePower) {
    this.powerNow = power;
    for (const listener of this.listeners) listener();
  }
  get hearing() {
    return this.listeners.size;
  }
}

describe("the stay-awake hold", () => {
  it("holds from the first work to the last, plugged in, with no direction", () => {
    const port = new StandInPort();
    const hold = new AwakeHold(port);
    expect(port.holds).toBe(0);
    hold.setWorking(true);
    expect(port.holds).toBe(1);
    hold.setWorking(true);
    expect(port.starts).toBe(1);
    hold.setWorking(false);
    expect(port.holds).toBe(0);
    expect(hold.held()).toBe(false);
  });

  it("sleeps as usual on battery by default, and holds again once plugged back in mid-work", () => {
    const port = new StandInPort();
    const changed: string[] = [];
    const hold = new AwakeHold(port, () => changed.push(port.powerNow));
    port.powerNow = "battery";
    hold.setWorking(true);
    expect(port.holds).toBe(0);
    expect(hold.line()).toEqual({ keeps: false, power: "battery", can: true });
    port.unplug("plugged");
    expect(port.holds).toBe(1);
    expect(changed).toEqual(["plugged"]);
    port.unplug("battery");
    expect(port.holds).toBe(0);
  });

  it("follows a direction to keep it awake on battery, and one to let it sleep plugged in", () => {
    const port = new StandInPort();
    const hold = new AwakeHold(port);
    port.powerNow = "battery";
    hold.setWorking(true);
    const direction = "Keep my laptop awake while the crew works, even on battery.";
    hold.setRule({ plugged: "keep", battery: "keep", direction });
    expect(port.holds).toBe(1);
    expect(hold.line()).toEqual({ keeps: true, power: "battery", can: true, direction });
    hold.setRule({ plugged: "sleep", battery: "usual", direction: "Let it sleep at night." });
    // On battery the usual default decided, so the row names no direction.
    expect(hold.line()).toEqual({ keeps: false, power: "battery", can: true });
    port.unplug("plugged");
    expect(port.holds).toBe(0);
    expect(hold.line().direction).toBe("Let it sleep at night.");
  });

  it("lets go at quit even while work still runs, stops hearing power, and never holds again", () => {
    const port = new StandInPort();
    const hold = new AwakeHold(port);
    hold.setWorking(true);
    expect(port.holds).toBe(1);
    hold.dispose();
    expect(port.holds).toBe(0);
    expect(port.hearing).toBe(0);
    hold.setWorking(false);
    hold.setWorking(true);
    hold.setRule({ plugged: "keep", battery: "keep" });
    expect(port.holds).toBe(0);
    hold.dispose();
    expect(port.holds).toBe(0);
  });

  it("never holds where the computer offers no way, and says so on its line", () => {
    const port = new StandInPort(false);
    const hold = new AwakeHold(port);
    hold.setWorking(true);
    expect(port.starts).toBe(0);
    expect(hold.line()).toEqual({ keeps: true, power: "plugged", can: false });
  });

  it("tries again on the next event after the system refused the hold", () => {
    const port = new StandInPort();
    const hold = new AwakeHold(port);
    port.refuses = true;
    hold.setWorking(true);
    expect(hold.held()).toBe(false);
    port.refuses = false;
    port.unplug("plugged");
    expect(hold.held()).toBe(true);
    expect(port.holds).toBe(1);
  });
});

describe("a computer that runs work, told by its home", () => {
  it("follows the rule its home sends for its own turns and answers its power", () => {
    const port = new StandInPort();
    port.powerNow = "battery";
    const hold = new AwakeHold(port);
    hold.setWorking(true);
    expect(port.holds).toBe(0);
    expect(answerAwakeOrder(hold, [{ plugged: "keep", battery: "keep" }])).toEqual({
      power: "battery",
      can: true,
    });
    expect(port.holds).toBe(1);
    answerAwakeOrder(hold, [{ plugged: "usual", battery: "sleep", direction: "Let it sleep." }]);
    expect(port.holds).toBe(0);
  });

  it("says it cannot hold where work mode has no way, and refuses a rule it cannot read", () => {
    expect(answerAwakeOrder(undefined, [{ plugged: "keep", battery: "keep" }])).toEqual({
      power: "plugged",
      can: false,
    });
    expect(() => answerAwakeOrder(undefined, [{ plugged: "always" }])).toThrow();
  });
});
