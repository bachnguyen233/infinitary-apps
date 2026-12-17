import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostEnv } from "../hostEnv";
import { WindowsJobs } from "./windowsProcesses";

// Each case starts one or two Node programs that allocate a few hundred megabytes.
vi.setConfig({ testTimeout: 30_000 });

/**
 * #480 (INF-11789's plan, part 3): a task program that fills a Windows PC's
 * commit limit broke the app's window, so every task program's job nests in
 * one crew job whose memory limit refuses the task programs' allocations
 * before the app's. Fixture: real Node programs this test starts and leads as
 * the app leads a crewmate's shell, real jobs and Windows' own refusal on the
 * crew job's port. Failure: a job that does not nest, a limit set at the wrong
 * offset or not at all, a refusal the port does not name, or a limit that
 * also holds the app, fails here. Windows only.
 */
const windows = process.platform === "win32";
const MIB = 1024 * 1024;

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});

/**
 * A Node program that waits for one line, then holds `mib` more megabytes in
 * 16 MiB pieces and prints how many it held and whether it was refused, and
 * runs until its input ends.
 */
function holder(mib: number): {
  child: ChildProcess;
  hold: () => Promise<{ heldMib: number; refused: boolean }>;
} {
  const source = `
    const held = [];
    let refused = false;
    process.stdin.once("data", () => {
      try {
        while (held.length * 16 < ${mib}) held.push(Buffer.alloc(16 * 1024 * 1024, 1));
      } catch {
        refused = true;
      }
      console.log(JSON.stringify({ heldMib: held.length * 16, refused }));
    });
    process.stdin.resume();
  `;
  const child = spawn(process.execPath, ["-e", source], {
    env: hostEnv(),
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  children.push(child);
  const answer = new Promise<{ heldMib: number; refused: boolean }>((resolve, reject) => {
    let text = "";
    child.stdout?.on("data", (chunk) => {
      text += chunk.toString();
      const end = text.indexOf("\n");
      if (end >= 0) resolve(JSON.parse(text.slice(0, end)));
    });
    child.once("exit", (code) => reject(new Error(`exited ${code} before it answered`)));
  });
  return {
    child,
    hold: () => {
      child.stdin?.write("go\n");
      return answer;
    },
  };
}

describe.skipIf(!windows)("task programs under the crew job's memory limit", () => {
  it("refuses a task program past the limit, names its task, and leaves the app's own allocations alone", async () => {
    const jobs = new WindowsJobs();
    expect(jobs.openCrew(256 * MIB)).toBe(true);
    const program = holder(512);
    const pid = program.child.pid as number;
    expect(jobs.lead(pid, undefined, { owner: "task-a", label: "node hold 512" })).toBeTruthy();

    const answer = await program.hold();

    expect(answer.refused).toBe(true);
    expect(answer.heldMib).toBeLessThan(256);
    expect(jobs.crewRefusals()).toContainEqual({
      pid,
      task: { owner: "task-a", label: "node hold 512" },
    });
    // The app's own process is outside the crew job: the same 512 MiB is not refused.
    const own = Buffer.alloc(512 * MIB, 1);
    expect(own.length).toBe(512 * MIB);
  });

  it("holds every task program to the limit together, refusing the one that crosses it", async () => {
    const jobs = new WindowsJobs();
    expect(jobs.openCrew(256 * MIB)).toBe(true);
    const first = holder(160);
    const second = holder(160);
    expect(
      jobs.lead(first.child.pid as number, undefined, { owner: "task-a", label: "first" }),
    ).toBeTruthy();
    expect(
      jobs.lead(second.child.pid as number, undefined, { owner: "task-b", label: "second" }),
    ).toBeTruthy();

    expect(await first.hold()).toEqual({ heldMib: 160, refused: false });
    const crossing = await second.hold();

    expect(crossing.refused).toBe(true);
    const refused = jobs.crewRefusals();
    expect(refused.length).toBeGreaterThan(0);
    expect(new Set(refused.map(({ task }) => task.owner))).toEqual(new Set(["task-b"]));
    // Each refusal is read once.
    expect(jobs.crewRefusals()).toEqual([]);
  });

  it("leads a program for no task outside the crew job, as the app's own reads run", async () => {
    const jobs = new WindowsJobs();
    expect(jobs.openCrew(256 * MIB)).toBe(true);
    const program = holder(320);
    expect(jobs.lead(program.child.pid as number)).toBeTruthy();

    expect(await program.hold()).toEqual({ heldMib: 320, refused: false });
    expect(jobs.crewRefusals()).toEqual([]);
  });
});
