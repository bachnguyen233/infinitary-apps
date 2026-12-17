import { type ChildProcess, spawn } from "node:child_process";
import type { AwakePort } from "@core/placed/stayAwake";
import { findOnPath } from "@core/userBin";
import type { AwakePower } from "@shared/awake";
import { settingFrom } from "@shared/envSettings";

type Electron = Pick<typeof import("electron"), "powerSaveBlocker" | "powerMonitor">;

/**
 * This computer's own way to stay awake (docs/helper.md, "Staying awake
 * while it works"), for the app and for work mode alike.
 *
 * On a Mac and a Windows PC it is Electron's `prevent-app-suspension`
 * blocker: macOS lists it under `pmset -g assertions` as the process's
 * NoIdleSleepAssertion (counted under PreventUserIdleSystemSleep) and Windows
 * under `powercfg /requests` as EXECUTION. Neither keeps the display on nor
 * stops a closed lid's sleep. Windows documents an execution request as
 * holding off idle sleep only where the PC sleeps by S3, so a Modern Standby
 * laptop may still sleep.
 *
 * On Linux, Chromium's blocker asks the desktop session over D-Bus, which a
 * computer running work with no one signed in to its screen does not have,
 * so the hold is `systemd-inhibit --what=idle:sleep` around a `cat` reading
 * this process's pipe: when this process ends, crash included, the pipe
 * closes, `cat` ends and logind lets the hold go. Without `systemd-inhibit`,
 * or once it could not hold, this computer cannot hold.
 *
 * `INFINITARY_STAND_IN_POWER` (`plugged` or `battery`) stands in for the
 * power source in a run that is not the packaged app, so a journey on a
 * plugged-in runner reads battery.
 */
export function electronAwakePort(options: {
  electron: Electron;
  platform: NodeJS.Platform;
  packaged: boolean;
  env: NodeJS.ProcessEnv;
  /** The environment a child gets (`hostEnv`). */
  childEnv: () => NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /**
   * Electron's power readings work only once the app is ready, which work
   * mode may not be when it starts: they are heard from then, and power reads
   * plugged in before.
   */
  ready?: Promise<unknown>;
  /** A test's stand-in for starting the Linux hold. */
  spawnInhibit?: (command: string, args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
}): AwakePort {
  const { electron, platform } = options;
  const listeners = new Set<() => void>();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  const standIn = options.packaged ? undefined : settingFrom(options.env, "STAND_IN_POWER");
  let ready = options.ready === undefined;
  const power = (): AwakePower => {
    if (standIn === "battery" || standIn === "plugged") return standIn;
    return ready && electron.powerMonitor.isOnBatteryPower() ? "battery" : "plugged";
  };
  const hear = () => {
    ready = true;
    electron.powerMonitor.on("on-ac", tell);
    electron.powerMonitor.on("on-battery", tell);
  };
  if (options.ready)
    void options.ready.then(() => {
      hear();
      tell();
    });
  else hear();
  const hearing = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  if (platform !== "linux") {
    let blocker: number | undefined;
    return {
      can: () => true,
      start: () => {
        blocker = electron.powerSaveBlocker.start("prevent-app-suspension");
        return electron.powerSaveBlocker.isStarted(blocker);
      },
      stop: () => {
        if (blocker !== undefined) electron.powerSaveBlocker.stop(blocker);
        blocker = undefined;
      },
      power,
      onPower: hearing,
    };
  }

  const inhibit = findOnPath("systemd-inhibit", options.childEnv());
  let failed = false;
  let child: ChildProcess | undefined;
  const spawnInhibit =
    options.spawnInhibit ??
    ((command: string, args: string[], env: NodeJS.ProcessEnv) =>
      spawn(command, args, { env, stdio: ["pipe", "ignore", "pipe"] }));
  return {
    can: () => inhibit !== undefined && !failed,
    start: () => {
      if (!inhibit || failed) return false;
      const started = spawnInhibit(
        inhibit,
        [
          "--what=idle:sleep",
          "--who=Infinitary",
          // i18n-exempt: the system's own list of holds shows it, which reads no catalog
          "--why=Your crew is working on this computer",
          "--mode=block",
          "cat",
        ],
        options.childEnv(),
      );
      child = started;
      let said = "";
      started.stderr?.on("data", (chunk: Buffer) => {
        said = `${said}${chunk.toString()}`.slice(-2_000);
      });
      // A spawn that fails emits only "error"; one that starts and ends emits "exit".
      const ended = (why: string) => {
        if (child !== started) return;
        child = undefined;
        // Ended while still wanted: logind refused it or is not running here.
        failed = true;
        // i18n-exempt: a log line
        options.log?.(`systemd-inhibit ended (${why}) while holding: ${said.trim() || "no word"}`);
        tell();
      };
      started.on("error", (error) => ended(error.message));
      started.on("exit", (code, signal) => ended(String(signal ?? code)));
      return true;
    },
    stop: () => {
      const held = child;
      child = undefined;
      held?.stdin?.end();
      held?.kill();
    },
    power,
    onPower: hearing,
  };
}
