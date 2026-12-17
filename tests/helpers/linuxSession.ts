import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { hostEnv } from "../../src/core/hostEnv";
import { scratchDir } from "./scratchDirs";

/**
 * A Linux desktop session of a probe's own (docs/test-cohorts.md): a scratch
 * HOME and a private session bus, on which the probe starts the real desktop
 * service it asks. Nothing reaches the person's own session.
 */
const APT_INSTALL = join(import.meta.dirname, "..", "..", "scripts", "apt-install.sh");

// A machine GitHub makes for one job and throws away: a probe may install there.
const throwaway =
  process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";

export function installed(command: string): boolean {
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${command}`], { env: hostEnv(), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Whether the probe runs here: where its services are installed, or may be. */
export function runsOnLinux(ready: () => boolean): boolean {
  return process.platform === "linux" && (throwaway || ready());
}

/**
 * Installs the probe's packages before its tests, on a throwaway runner that
 * lacks them. Every install on a runner machine goes through
 * scripts/apt-install.sh (docs/testing.md, "The runner's automatic updates"),
 * which ends a list refresh that stalls on a slow mirror and starts it again.
 * The hook awaits it as a child, never synchronously: a synchronous child
 * holds the worker's event loop, so the hook's limit can never fire, and a
 * stalled refresh holds a whole CI test group until the job's own limit, with
 * no failed test file to name. Its output comes through pipes, so a process
 * the hook leaves behind never holds the job's own output open.
 */
export function installsHere(packages: readonly string[], ready: () => boolean): void {
  let installing:
    | { child: ChildProcess; ended: Promise<[number | null, NodeJS.Signals | null]> }
    | undefined;

  beforeAll(async () => {
    if (ready() || !throwaway) return;
    const child = spawn(APT_INSTALL, ["--no-install-recommends", ...packages], {
      env: hostEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    const ended = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve([code, signal]));
    });
    installing = { child, ended };
    const [code, signal] = await ended;
    installing = undefined;
    if (code !== 0)
      throw new Error(
        `scripts/apt-install.sh ended with ${signal ?? `status ${code}`} before installing ${packages.join(", ")}; its lines above say why`,
      );
  }, 450_000);

  // The install's limit passed while it still ran: end its process group,
  // apt under it included. apt runs as root under sudo, so only root may
  // signal it; the wait for the helper's end is what shows the group ended.
  afterAll(async () => {
    const running = installing;
    installing = undefined;
    if (!running) return;
    spawnSync("sudo", ["-n", "kill", "-TERM", "--", `-${running.child.pid}`], {
      env: hostEnv(),
      stdio: "inherit",
    });
    await running.ended;
  });
}

/** A scratch HOME and the environment of a session in it, with no bus yet. */
export function scratchSession(prefix: string): {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
} {
  const root = realpathSync(scratchDir(prefix));
  const home = join(root, "home");
  const runtime = join(root, "run");
  mkdirSync(home, { recursive: true });
  mkdirSync(runtime, { mode: 0o700 });
  return {
    root,
    home,
    env: {
      PATH: hostEnv().PATH,
      HOME: home,
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_RUNTIME_DIR: runtime,
      LANG: "C.UTF-8",
    },
  };
}

/** Starts the session's private bus and names it in its environment. */
export async function sessionBus(env: NodeJS.ProcessEnv): Promise<void> {
  const daemon = spawn("dbus-daemon", ["--session", "--nofork", "--print-address=1"], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: daemon.stdout });
  env.DBUS_SESSION_BUS_ADDRESS = await new Promise<string>((resolve) =>
    lines.once("line", (line) => resolve(line.trim())),
  );
}

/** Every process still running with this scratch HOME: the bus, its services, the children. */
export function sessionProcesses(home: string): number[] {
  const marker = `HOME=${home}\0`;
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, "utf8").includes(marker);
      } catch {
        return false;
      }
    })
    .map(Number);
}

/** Ends every process of the session, and waits until none is left. */
export async function endSession(home: string, timeout?: number): Promise<void> {
  for (const pid of sessionProcesses(home)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  await vi.waitFor(() => expect(sessionProcesses(home)).toEqual([]), { timeout });
}
