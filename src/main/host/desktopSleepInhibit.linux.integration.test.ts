import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  endSession,
  installed,
  installsHere,
  runsOnLinux,
  scratchSession,
  sessionBus,
} from "../../../tests/helpers/linuxSession";
import { electronAwakePort } from "../awakeHold";
import { LINUX_HOLD_LOOK_MS } from "../linuxAwakeHold";

/**
 * Staying awake on REAL Linux services (a probe, docs/test-cohorts.md):
 * GNOME's session manager and Xfce's power service on a private session bus
 * and display, and this machine's own systemd.
 *
 * Intent: INF-14680 - the captain chose "the desktop's own blocker;
 * systemd's idle lock where none exists", and the plan it belongs to lets
 * the display sleep. Each service is asked what it holds over gdbus, or
 * systemd-inhibit's own list is read, never the app.
 */
const PACKAGES = [
  "gnome-session-bin",
  "xfce4-power-manager",
  "dbus-daemon",
  "libglib2.0-bin",
  "xvfb",
];
const ready = () =>
  ["gnome-session", "xfce4-power-manager", "dbus-daemon", "gdbus", "Xvfb"].every(installed) &&
  existsSync("/run/systemd/system");

let sessionHome = "";
async function endDesktop(timeout?: number) {
  if (sessionHome) await endSession(sessionHome, timeout);
  sessionHome = "";
}
afterEach(async () => {
  vi.useRealTimers();
  await endDesktop();
});

/** A private bus with no desktop on it, as a computer with no one signed in to its screen has. */
async function signedOut() {
  const { root, home, env } = scratchSession("awake-desktop-");
  sessionHome = home;
  await sessionBus(env);
  return { root, env };
}

function call(
  env: NodeJS.ProcessEnv,
  name: string,
  path: string,
  method: string,
  ...args: string[]
) {
  return execFileSync(
    "gdbus",
    ["call", "--session", "--dest", name, "--object-path", path, "--method", method, ...args],
    { env, encoding: "utf8" },
  ).trim();
}

/** Starts a desktop's own service on the session's bus and a display of its own. */
async function startDesktop(
  env: NodeJS.ProcessEnv,
  name: string,
  command: string,
  args: string[],
  timeout?: number,
): Promise<ChildProcess> {
  const display = spawn("Xvfb", ["-displayfd", "1", "-nolisten", "tcp"], {
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const lines = createInterface({ input: display.stdout });
  env.DISPLAY = await new Promise<string>((resolve) =>
    lines.once("line", (line) => resolve(`:${line.trim()}`)),
  );
  const desktop = spawn(command, args, { env, stdio: "ignore" });
  // expect.poll refuses a hook, where the first start runs.
  await vi.waitFor(
    () =>
      expect(
        call(
          env,
          "org.freedesktop.DBus",
          "/org/freedesktop/DBus",
          "org.freedesktop.DBus.NameHasOwner",
          name,
        ),
      ).toBe("(true,)"),
    { timeout },
  );
  return desktop;
}

const GNOME = "org.gnome.SessionManager";

async function startGnome(timeout?: number): Promise<NodeJS.ProcessEnv> {
  const { root, env } = await signedOut();
  const data = join(root, "data");
  mkdirSync(join(data, "gnome-session", "sessions"), { recursive: true });
  writeFileSync(
    join(data, "gnome-session", "sessions", "probe.session"),
    "[GNOME Session]\nName=probe\nRequiredComponents=\n",
  );
  await startDesktop(
    // An empty configuration folder, so nothing of the machine's own starts with the session.
    Object.assign(env, { XDG_DATA_DIRS: `${data}:/usr/share`, XDG_CONFIG_DIRS: data }),
    GNOME,
    "gnome-session",
    ["--disable-acceleration-check", "--session=probe"],
    timeout,
  );
  return env;
}

function port(env: NodeJS.ProcessEnv) {
  return electronAwakePort({
    electron: {
      powerSaveBlocker: {} as never,
      powerMonitor: { isOnBatteryPower: () => false, on: () => {} } as never,
    },
    platform: "linux",
    packaged: true,
    env,
    childEnv: () => env,
  });
}

/** Infinitary's holds in systemd's own list. */
const systemdHolds = () =>
  execFileSync("systemd-inhibit", ["--list", "--no-pager"], {
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", COLUMNS: "300" },
    encoding: "utf8",
  })
    .split("\n")
    .filter((line) => line.startsWith("Infinitary"))
    .map((line) => line.replace(/\s+/g, " ").trim());

describe.skipIf(!runsOnLinux(ready))("staying awake on a real Linux desktop", () => {
  installsHere(PACKAGES, ready);

  // The first start after an install reads the desktop off the disk, 2 to 4 s
  // on a hosted runner against 0.3 s for each later one, so it is spent here
  // and no test's limit has to hold it.
  beforeAll(async () => {
    try {
      await startGnome(40_000);
    } finally {
      await endDesktop(10_000);
    }
  }, 60_000);

  it("asks GNOME not to suspend, and leaves it free to turn the display off", async () => {
    const env = await startGnome();
    // GNOME's flags: 4 stops the suspend, 8 keeps the session from going
    // idle, which is what keeps a display on.
    const inhibited = (flag: 4 | 8) =>
      call(env, GNOME, "/org/gnome/SessionManager", `${GNOME}.IsInhibited`, String(flag));
    expect(inhibited(4)).toBe("(false,)");
    const awake = port(env);
    expect(awake.start()).toBe(true);
    await expect.poll(() => inhibited(4)).toBe("(true,)");
    expect(inhibited(8)).toBe("(false,)");
    expect(systemdHolds()).toEqual([]);
    awake.stop();
    await expect.poll(() => inhibited(4)).toBe("(false,)");
  });

  it("asks Xfce's power service, and goes to systemd's idle lock once the desktop has ended", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { env } = await signedOut();
    const name = "org.freedesktop.PowerManagement";
    const desktop = await startDesktop(env, name, "xfce4-power-manager", ["--no-daemon"]);
    const holders = () =>
      call(env, name, "/org/freedesktop/PowerManagement/Inhibit", `${name}.Inhibit.GetInhibitors`);
    const awake = port(env);
    expect(awake.start()).toBe(true);
    await expect.poll(holders).toBe("(['Infinitary'],)");
    expect(systemdHolds()).toEqual([]);
    awake.stop();
    await expect.poll(holders).toBe("(@as [],)");

    awake.start();
    await expect.poll(holders).toBe("(['Infinitary'],)");
    const ended = new Promise((resolve) => desktop.once("exit", resolve));
    desktop.kill();
    await ended;
    vi.advanceTimersByTime(LINUX_HOLD_LOOK_MS);
    await expect.poll(() => systemdHolds().length).toBe(1);
    awake.stop();
    await expect.poll(systemdHolds).toEqual([]);
  });

  it("holds idle sleep alone in systemd's list where no one is signed in", async () => {
    const { env } = await signedOut();
    const awake = port(env);
    expect(awake.start()).toBe(true);
    await expect
      .poll(systemdHolds)
      .toEqual([expect.stringMatching(/ idle Your crew is working on this computer block$/)]);
    awake.stop();
    await expect.poll(systemdHolds).toEqual([]);
    expect(awake.can()).toBe(true);
  });
});
