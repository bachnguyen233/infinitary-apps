import { awakeLineOf } from "@shared/awake";
import * as m from "@shared/i18n/messages.generated";
import { describe, expect, it } from "vitest";
import { awakeWords } from "./ownComputerNames";

// INF-14680 review finding row-says-battery-when-plugged: a plugged-in
// computer a direction lets sleep, with no direction named, must not read
// "on battery" on its Settings -> Devices row.
describe("a computer's stay-awake line", () => {
  it("says it sleeps as usual, not on battery, when it is plugged in and no direction is named", () => {
    const line = awakeLineOf({ plugged: "sleep", battery: "usual" }, "plugged", true);
    expect(awakeWords(line)).toBe(m.settingsDevicesAwakeSleeps());
  });

  it("says on battery only on battery", () => {
    const line = awakeLineOf({ plugged: "usual", battery: "usual" }, "battery", true);
    expect(awakeWords(line)).toBe(m.settingsDevicesAwakeBattery());
  });
});
