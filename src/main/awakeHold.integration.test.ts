import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { electronAwakePort } from "./awakeHold";

/**
 * INF-14680 (from INF-14670's approved plan): on Linux the hold is the
 * system's sleep inhibit where one exists; otherwise the row says Infinitary
 * cannot keep the computer awake. A real child stands in for
 * `systemd-inhibit`, so the pipe, the exit and the stop are the real ones.
 */
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function inhibitOnPath(script: string): { env: NodeJS.ProcessEnv; said: string; pid: string } {
  const folder = mkdtempSync(join(tmpdir(), "awake-"));
  folders.push(folder);
  const said = join(folder, "args");
  const pid = join(folder, "pid");
  const path = join(folder, "systemd-inhibit");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${said}'\necho $$ > '${pid}'\n${script}\n`,
  );
  chmodSync(path, 0o755);
  return { env: { PATH: `${folder}:/usr/bin:/bin` }, said, pid };
}

const electron = {
  powerSaveBlocker: {} as never,
  powerMonitor: { isOnBatteryPower: () => false, on: () => {} } as never,
};

/** Node answers ESRCH only once it has collected the child, as it tells of its exit. */
const runs = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the Linux hold", () => {
  it("holds idle sleep through systemd-inhibit until stopped", async () => {
    const { env, said, pid } = inhibitOnPath('exec "$5"');
    const port = electronAwakePort({
      electron,
      platform: "linux",
      packaged: true,
      env,
      childEnv: () => env,
    });
    expect(port.can()).toBe(true);
    expect(port.start()).toBe(true);
    const child = await vi.waitFor(() => {
      const id = Number(readFileSync(pid, "utf8"));
      expect(id).toBeGreaterThan(0);
      return id;
    });
    expect(runs(child)).toBe(true);
    expect(readFileSync(said, "utf8").split("\n")).toEqual([
      "--what=idle:sleep",
      "--who=Infinitary",
      "--why=Your crew is working on this computer",
      "--mode=block",
      "cat",
      "",
    ]);
    port.stop();
    await vi.waitFor(() => expect(runs(child)).toBe(false));
    // A stop is not a failure: the next work holds again.
    expect(port.can()).toBe(true);
  });

  it("says it cannot hold once systemd-inhibit ends on its own, and tells the hold to look again", async () => {
    const { env } = inhibitOnPath("echo 'Failed to inhibit: Access denied' >&2; exit 1");
    const lines: string[] = [];
    let told = 0;
    const port = electronAwakePort({
      electron,
      platform: "linux",
      packaged: true,
      env,
      childEnv: () => env,
      log: (line) => lines.push(line),
    });
    port.onPower(() => {
      told += 1;
    });
    expect(port.start()).toBe(true);
    await vi.waitFor(() => expect(port.can()).toBe(false));
    expect(told).toBe(1);
    expect(port.start()).toBe(false);
    expect(lines.join("\n")).toContain("Access denied");
  });

  it("cannot hold where systemd-inhibit is missing", () => {
    const env = { PATH: "/nonexistent" };
    const port = electronAwakePort({
      electron,
      platform: "linux",
      packaged: true,
      env,
      childEnv: () => env,
    });
    expect(port.can()).toBe(false);
    expect(port.start()).toBe(false);
  });

  it("reads the power stand-in only outside the packaged app", () => {
    const env = { INFINITARY_STAND_IN_POWER: "battery", PATH: "/nonexistent" };
    const run = (packaged: boolean) =>
      electronAwakePort({
        electron,
        platform: "darwin",
        packaged,
        env,
        childEnv: () => env,
      }).power();
    expect(run(false)).toBe("battery");
    expect(run(true)).toBe("plugged");
  });
});
