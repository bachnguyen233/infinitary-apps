import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostEnv } from "../hostEnv";
import { WindowsJobs } from "./windowsProcesses";

// Each case starts two or three Node programs.
vi.setConfig({ testTimeout: 30_000 });

/**
 * INF-15012: after the app restarts on Windows, the heavy-run line finds
 * each saved run's job again by its name (`WindowsJobs.adopt`) and reads a
 * job it cannot open as ended (docs/heavy-runs.md, "On Windows"). Windows
 * drops a job's name once the last handle to the job closes, while programs
 * are still in it, so the app that made the job exits before the reopen.
 * Fixture: real Node programs, a separate Node program that leads the run's
 * job through the real `WindowsJobs` as the line does and then exits, and the
 * system's own jobs. Failure: a reopen that cannot find a job whose program
 * still runs fails here. Windows only.
 */
const windows = process.platform === "win32";
const WINDOWS_PROCESSES = pathToFileURL(resolve(__dirname, "windowsProcesses.ts")).href;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

/** A Node program running `source`, and each line it prints, in order. */
function start(source: string): { child: ChildProcess; line: () => Promise<string> } {
  const child = spawn(process.execPath, ["-e", source], {
    env: hostEnv(),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  const printed: string[] = [];
  const waiting: ((line: string) => void)[] = [];
  let text = "";
  child.stdout?.on("data", (chunk) => {
    text += chunk.toString();
    for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
      const line = text.slice(0, end).trim();
      text = text.slice(end + 1);
      const wake = waiting.shift();
      if (wake) wake(line);
      else printed.push(line);
    }
  });
  return {
    child,
    line: () => {
      const line = printed.shift();
      return line !== undefined ? Promise.resolve(line) : new Promise((wake) => waiting.push(wake));
    },
  };
}

/**
 * The app that made the run's job: a Node program of its own that leads the
 * program `pid` in a job as the heavy-run line does at a run's first claim
 * (`lead`, then `adopt` as it tracks the saved hold, and a reading of the
 * job's members), prints the leader's birth and exits, closing every handle
 * it held.
 */
async function leadAndExit(pid: number): Promise<string> {
  const source = `
    const { WindowsJobs } = await import(process.argv[1]);
    const jobs = new WindowsJobs();
    const pid = Number(process.argv[2]);
    const started = jobs.lead(pid);
    const kept = started !== undefined && jobs.adopt(pid, started);
    console.log(JSON.stringify({ started, kept, members: jobs.members()?.get(pid) ?? null }));
  `;
  const app = spawn(
    process.execPath,
    ["--input-type=module", "-e", source, WINDOWS_PROCESSES, String(pid)],
    { env: hostEnv(), stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
  );
  let text = "";
  app.stdout?.on("data", (chunk) => {
    text += chunk.toString();
  });
  const [code] = await once(app, "exit");
  expect(code).toBe(0);
  const made = JSON.parse(text.trim()) as { started?: string; kept: boolean; members: number[] };
  expect(made).toMatchObject({ started: expect.stringMatching(/^win:\d+$/), kept: true });
  expect(made.members).toEqual([pid]);
  return made.started ?? "";
}

describe.skipIf(!windows)("a heavy run's job after the app that made it exits", () => {
  it("finds the job again while the run's program still runs", async () => {
    const run = start("process.stdin.resume();console.log('ready');");
    expect(await run.line()).toBe("ready");
    const leader = run.child.pid ?? 0;

    const started = await leadAndExit(leader);

    const restarted = new WindowsJobs();
    expect(restarted.adopt(leader, started)).toBe(true);
    expect(restarted.members()?.get(leader)).toEqual([leader]);
    expect(restarted.exists(leader)).toBe(true);
  });

  it("finds the job again after its leader ended, leaving a program it started while the app was gone", async () => {
    const run = start(
      `process.stdin.once('data',()=>{const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});c.unref();console.log(c.pid);process.exit(0)});console.log('ready');`,
    );
    expect(await run.line()).toBe("ready");
    const leader = run.child.pid ?? 0;
    const ended = once(run.child, "exit");

    const started = await leadAndExit(leader);
    run.child.stdin?.write("go\n");
    const left = Number(await run.line());
    await ended;

    try {
      const restarted = new WindowsJobs();
      expect(restarted.adopt(leader, started)).toBe(true);
      expect(restarted.members()?.get(leader)).toEqual([left]);
      expect(restarted.exists(leader)).toBe(true);
    } finally {
      process.kill(left);
    }
  });
});
