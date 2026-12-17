import { AwakeHold } from "@core/placed/stayAwake";
import * as electron from "electron";
import { electronAwakePort } from "../../../src/main/awakeHold";

/**
 * A bare Electron app holding the product's own stay-awake hold, for
 * `src/main/awakeHold.windows.integration.test.ts`. Power reads plugged in, as the
 * default rule holds only then.
 */
declare global {
  var awakeHold: AwakeHold | undefined;
}

void electron.app.whenReady().then(() => {
  globalThis.awakeHold = new AwakeHold(
    electronAwakePort({
      electron,
      platform: process.platform,
      packaged: false,
      env: { INFINITARY_STAND_IN_POWER: "plugged" },
      childEnv: () => ({}),
    }),
  );
});
electron.app.on("window-all-closed", () => {});
