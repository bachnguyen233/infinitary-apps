import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import koffi from "koffi";
import type { Scenario } from "../e2e/mockProvider";
import {
  ANSWER_PROMPT_MARKER,
  CANCEL_PROMPT_MARKER,
  SPAWN_PROMPT_MARKER,
} from "../e2e/mockProvider";
import { promptInput } from "../e2e/prompt";
import { startedLine, taskKey } from "../e2e/rails";
import { scratchDir } from "../helpers/scratchDirs";
import { launchInstalled } from "../installed/installedApp";
import { psList, removalEntries, screenshot, uninstallerOf } from "./windowsMachine";

/*
 * A diagnostic, never committed to main: does a task program that fills the
 * commit limit stop or break the installed app on a fresh Windows 11 PC?
 * It records what happened and fails only when the journey itself could not run.
 */

const evidence = process.env.INFINITARY_INSTALLED_EVIDENCE ?? scratchDir("commit-evidence-");
mkdirSync(evidence, { recursive: true });
const ticks = join(evidence, "ticks.jsonl");
const note = (row: Record<string, unknown>) =>
  appendFileSync(ticks, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);

const MARKER = "fill the commit limit";
const HOG = "hog.ps1";

// The crewmate runs in a worktree of its own, so the hog writes where the journey reads.
const hogDir = scratchDir("commit-hog-");
// A program that commits and touches 64 MiB at a time and, once refused, keeps
// what it holds and keeps asking for 60 seconds, then ends: Node ends itself at
// the first refusal, and a hog that never ends lost the runner (run 50114718506).
const hogCs = `using System; using System.IO; using System.Runtime.InteropServices; using System.Threading;
public static class Hog {
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr VirtualAlloc(IntPtr a, UIntPtr size, uint type, uint protect);
  static string log; static DateTime t0;
  static void Log(long mib, long fails, string error) {
    try { File.AppendAllText(log, "{\\"t\\":" + (long)(DateTime.UtcNow - t0).TotalMilliseconds + ",\\"mib\\":" + mib + ",\\"fails\\":" + fails + (error == null ? "" : ",\\"error\\":\\"" + error + "\\"") + "}\\n"); } catch {}
  }
  public static void Run(string dir) {
    t0 = DateTime.UtcNow; log = Path.Combine(dir, "hog-log.txt");
    File.WriteAllText(Path.Combine(dir, "hog-pid.txt"), System.Diagnostics.Process.GetCurrentProcess().Id.ToString());
    long mib = 0, fails = 0, lastLog = 0; DateTime firstFail = DateTime.UtcNow; const int chunk = 64 << 20;
    while (true) {
      IntPtr p = VirtualAlloc(IntPtr.Zero, (UIntPtr)(ulong)chunk, 0x3000, 0x04);
      if (p != IntPtr.Zero) {
        for (int o = 0; o < chunk; o += 4096) Marshal.WriteByte(p, o, 1);
        mib += 64; if (mib - lastLog >= 1024) { lastLog = mib; Log(mib, fails, null); }
        Thread.Sleep(20);
      } else {
        fails++; if (fails == 1) firstFail = DateTime.UtcNow;
        if ((DateTime.UtcNow - firstFail).TotalSeconds > 60) { Log(mib, fails, "done"); Environment.Exit(0); }
        if (fails == 1 || fails % 50 == 0) Log(mib, fails, "VirtualAlloc " + Marshal.GetLastWin32Error());
        Thread.Sleep(100);
      }
    }
  }
}`;
const hogSource = `param([string]$Dir)
Add-Type -TypeDefinition (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'hog.cs'))
[Hog]::Run($Dir)
`;

const hogScenario: Scenario = () => (request) => {
  const { isFirstmate, wantsStream, body } = request;
  if (isFirstmate || !wantsStream || !body.includes(MARKER)) return undefined;
  if (!body.includes(HOG))
    return {
      calls: [
        {
          name: "bash",
          args: { command: `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${HOG} '${hogDir.replaceAll("\\", "/")}'`, background: true },
        },
      ],
    };
  return undefined;
};

type MemoryStatus = {
  dwLength: number;
  dwMemoryLoad: number;
  ullTotalPhys: number;
  ullAvailPhys: number;
  ullTotalPageFile: number;
  ullAvailPageFile: number;
  ullTotalVirtual: number;
  ullAvailVirtual: number;
  ullAvailExtendedVirtual: number;
};
const kernel32 = koffi.load("kernel32.dll");
const MEMORYSTATUSEX = koffi.struct("MEMORYSTATUSEX", {
  dwLength: "uint32",
  dwMemoryLoad: "uint32",
  ullTotalPhys: "uint64",
  ullAvailPhys: "uint64",
  ullTotalPageFile: "uint64",
  ullAvailPageFile: "uint64",
  ullTotalVirtual: "uint64",
  ullAvailVirtual: "uint64",
  ullAvailExtendedVirtual: "uint64",
});
const GlobalMemoryStatusEx = kernel32.func(
  "bool __stdcall GlobalMemoryStatusEx(_Inout_ MEMORYSTATUSEX *lpBuffer)",
);
const MIB = 1024 * 1024;
function memory() {
  const status = { dwLength: 64 } as MemoryStatus;
  GlobalMemoryStatusEx(status);
  return {
    load: status.dwMemoryLoad,
    physMiB: Math.round(Number(status.ullTotalPhys) / MIB),
    availPhysMiB: Math.round(Number(status.ullAvailPhys) / MIB),
    commitLimitMiB: Math.round(Number(status.ullTotalPageFile) / MIB),
    availCommitMiB: Math.round(Number(status.ullAvailPageFile) / MIB),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function within<T>(ms: number, work: Promise<T>): Promise<T | "timeout" | string> {
  const started = Date.now();
  try {
    const result = await Promise.race([
      work,
      new Promise<"timeout">((done) => setTimeout(() => done("timeout"), ms)),
    ]);
    return result;
  } catch (error) {
    return `error after ${Date.now() - started} ms: ${String(error).slice(0, 300)}`;
  }
}

function project(git: string): string {
  const dir = scratchDir("commit-limit-repo-");
  const origin = scratchDir("commit-limit-origin-");
  execFileSync(git, ["init", "--bare", "--initial-branch=main", origin]);
  const run = (...args: string[]) => execFileSync(git, ["-C", dir, ...args]);
  run("init", "--initial-branch=main");
  run("config", "user.name", "Test");
  run("config", "user.email", "test@localhost");
  writeFileSync(join(dir, HOG), hogSource);
  writeFileSync(join(dir, "hog.cs"), hogCs);
  writeFileSync(join(dir, ".gitignore"), "hog-pid.txt\nhog-log.txt\n");
  run("add", "-A");
  run("commit", "-m", "init");
  run("remote", "add", "origin", origin);
  run("push", "origin", "main");
  return dir;
}

test("a task program that fills the commit limit: what happens to the installed app", async () => {
  test.setTimeout(55 * 60_000);
  const [entry] = removalEntries();
  if (!entry) throw new Error("The app is not installed");
  process.env.INFINITARY_INSTALLED_APP = join(dirname(uninstallerOf(entry)), "Infinitary.exe");
  const git = join(process.env.LOCALAPPDATA as string, "Programs", "Git", "cmd", "git.exe");
  note({ phase: "machine", memory: memory(), cpus: (await import("node:os")).cpus().length });
  try {
    note({
      phase: "pagefile",
      settings: psList<unknown>(
        "Get-CimInstance Win32_PageFileUsage | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage; Get-CimInstance Win32_ComputerSystem | Select-Object AutomaticManagedPagefile; Get-CimInstance Win32_PageFileSetting | Select-Object Name,InitialSize,MaximumSize; Get-PSDrive C | Select-Object Used,Free",
      ),
    });
  } catch (error) {
    note({ phase: "pagefile", error: String(error) });
  }

  const app = await launchInstalled({ scenarios: [hogScenario] });
  const appPid = app.process.pid ?? 0;
  let appExit: unknown = null;
  app.process.once("exit", (code, signal) => {
    appExit = { code, signal, at: new Date().toISOString() };
    note({ phase: "app-exit", code, signal });
  });
  let rendererGone: unknown = null;
  app.page.on("crash", () => {
    rendererGone = new Date().toISOString();
    note({ phase: "renderer-crash" });
  });
  app.page.on("close", () => note({ phase: "page-close" }));
  const verdict: Record<string, unknown> = {};
  try {
    const { page } = app;
    const repo = project(git);
    await page.evaluate((path) => window.infinitary.repos.setup({ kind: "adopt", path }), repo);
    const title = `${MARKER} in ${basename(repo)}`;
    const input = promptInput(page);

    const probe = async (phase: string) => {
      const t = Date.now();
      const health = await within(
        10_000,
        page.evaluate(() => window.infinitary.app.healthcheck().then((h) => h.platform)),
      );
      const healthMs = Date.now() - t;
      const t2 = Date.now();
      const board = await within(
        10_000,
        page.evaluate(() => window.infinitary.tasks.board().then((b) => b.tasks.length)),
      );
      const boardMs = Date.now() - t2;
      let hog: string | null = null;
      try {
        const lines = readFileSync(join(hogDir, "hog-log.txt"), "utf8").trim().split("\n");
        hog = lines[lines.length - 1] ?? null;
      } catch {}
      const row = {
        phase,
        appAlive: alive(appPid),
        appExit,
        rendererGone,
        health,
        healthMs,
        board,
        boardMs,
        memory: memory(),
        hog,
      };
      note(row);
      return row;
    };

    for (let i = 0; i < 10; i++) {
      await probe("baseline");
      await new Promise((r) => setTimeout(r, 1000));
    }
    await screenshot(join(evidence, "01-baseline.png"));

    await input.click();
    await input.fill(`${SPAWN_PROMPT_MARKER} ${title}`);
    await input.press("Enter");
    const key = await taskKey(page, title);
    await expect(startedLine(page, key)).toBeVisible({ timeout: 180_000 });
    note({ phase: "task-started", key });
    await expect.poll(() => existsSync(join(hogDir, "hog-pid.txt")), { timeout: 300_000 }).toBe(true);
    const hogPid = Number(readFileSync(join(hogDir, "hog-pid.txt"), "utf8"));
    note({ phase: "hog-started", hogPid });

    // Fill: until the hog's first refused allocation, or 20 minutes.
    const fillStart = Date.now();
    let firstRefusal: number | null = null;
    while (Date.now() - fillStart < 20 * 60_000) {
      const row = await probe("filling");
      const hogLog = existsSync(join(hogDir, "hog-log.txt"))
        ? readFileSync(join(hogDir, "hog-log.txt"), "utf8")
        : "";
      if (hogLog.includes('"error"')) {
        firstRefusal = Date.now();
        break;
      }
      if (!alive(hogPid)) {
        note({ phase: "hog-gone-while-filling" });
        break;
      }
      if (!row.appAlive) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    verdict.fillSeconds = Math.round((Date.now() - fillStart) / 1000);
    verdict.reachedLimit = firstRefusal !== null;
    try {
      await screenshot(join(evidence, "02-at-limit.png"));
    } catch (error) {
      note({ phase: "screenshot-at-limit", error: String(error) });
    }

    // Hold at the limit for 3 minutes while the hog keeps asking.
    const holdStart = Date.now();
    let worstHealthMs = 0;
    let failedProbes = 0;
    while (Date.now() - holdStart < 3 * 60_000) {
      const row = await probe("holding");
      worstHealthMs = Math.max(worstHealthMs, row.healthMs);
      if (row.health !== "win32" || row.board === "timeout" || typeof row.board === "string")
        failedProbes++;
      if (!row.appAlive) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    verdict.hogAliveAfterHold = alive(hogPid);
    // What the change under test tells: the task's Activity line and the crewmate's wake.
    const told = await within(
      30_000,
      page.evaluate(async (wanted) => {
        const board = await window.infinitary.tasks.board();
        const row = board.tasks.find((task) => task.title === wanted);
        if (!row) return { activity: [] as string[] };
        const detail = await window.infinitary.tasks.detail(row.id);
        return {
          id: row.id,
          activity: detail.activityLog.map((line) => line.text).filter((text) => /memory/i.test(text)),
        };
      }, title),
    );
    verdict.activityWhileHeld = told;
    verdict.crewmateWake = app.mockProvider
      .requestBodies()
      .filter((body) => body.includes("asked for more memory"))
      .map((body) => {
        const at = body.indexOf("asked for more memory");
        return body.slice(Math.max(0, at - 200), at + 700);
      })
      .slice(0, 2);
    note({ phase: "told", told, wakes: (verdict.crewmateWake as string[]).length });
    verdict.worstHealthMsWhileHeld = worstHealthMs;
    verdict.failedProbesWhileHeld = failedProbes;

    // The first mate, asked while the hog holds the limit.
    const before = app.mockProvider.requestBodies().length;
    const asked = await within(
      120_000,
      (async () => {
        await input.click();
        await input.fill(`${ANSWER_PROMPT_MARKER} about the weather`);
        await input.press("Enter");
        await expect
          .poll(() => app.mockProvider.requestBodies().length, { timeout: 110_000 })
          .toBeGreaterThan(before);
        return "asked";
      })(),
    );
    verdict.firstmateWhileHeld = asked;
    note({ phase: "firstmate-asked", asked });
    try {
      await screenshot(join(evidence, "03-firstmate-while-held.png"));
    } catch {}

    // Cancel the task; the app should come back.
    const cancelled = await within(
      60_000,
      (async () => {
        await input.click();
        await input.fill(`${CANCEL_PROMPT_MARKER}${title}`);
        await input.press("Enter");
        return "sent";
      })(),
    );
    note({ phase: "cancel", cancelled });
    const recoverStart = Date.now();
    while (Date.now() - recoverStart < 90_000) {
      await probe("after-cancel");
      await new Promise((r) => setTimeout(r, 1000));
    }
    verdict.hogAliveAfterCancel = alive(hogPid);
    try {
      await screenshot(join(evidence, "04-after-cancel.png"));
    } catch {}
  } finally {
    verdict.appAliveAtEnd = alive(appPid);
    verdict.appExit = appExit;
    verdict.rendererGone = rendererGone;
    try {
      verdict.appProcessesAtEnd = psList<unknown>(
        "Get-Process -Name Infinitary -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PagedMemorySize64",
      );
    } catch (error) {
      verdict.appProcessesAtEnd = String(error);
    }
    try {
      writeFileSync(
        join(evidence, "events.json"),
        JSON.stringify(
          psList<unknown>(
            "Get-WinEvent -FilterHashtable @{LogName='System','Application'; StartTime=(Get-Date).AddMinutes(-60)} -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -match 'Resource-Exhaustion|Application Error|Windows Error Reporting|Application Hang|Srv|Kernel-Memory|PageFile' -or $_.Id -in 2004,26,1000,1001,1002 } | Select-Object TimeCreated,ProviderName,Id,LevelDisplayName,@{n='Message';e={($_.Message -split \"`n\")[0..12] -join ' | '}}",
          ),
          null,
          2,
        ),
      );
    } catch (error) {
      note({ phase: "events", error: String(error) });
    }
    writeFileSync(join(evidence, "verdict.json"), JSON.stringify(verdict, null, 2));
    note({ phase: "verdict", verdict });
    await app.close().catch((error) => note({ phase: "close", error: String(error) }));
  }
});
