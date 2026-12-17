import { totalmem } from "node:os";
import type { CrewMemoryEvent, LoadSnapshot } from "@shared/load";
import { crewCeiling } from "../crewGroups";
import {
  CREW_EVENT_KEEP_MS,
  CREW_EVENTS_MAX,
  CREW_MEMORY_INTERVAL_MS,
  HELD_QUIET_MS,
} from "./crewMemory";
import {
  type CrewTask,
  readWindowsCommits,
  readWindowsProcesses,
  type WindowsJobs,
  windowsJobs,
} from "./windowsProcesses";

/**
 * Holds every task program on a Windows PC under one memory ceiling, and
 * tells a task's crewmate when Windows refused one of its programs memory
 * there (#480, INF-11789's plan, part 3).
 *
 * Windows has no out-of-memory killer: a program that fills the commit limit
 * (installed memory plus the page file) makes every other program's next
 * allocation fail, the app's included, and a renderer that cannot allocate
 * crashes. Each task program the app starts leads a job of its own inside
 * one crew job (`WindowsJobs.openCrew`), which limits the private memory of
 * all of them together to part 2's ceiling: installed memory less a reserve
 * for the app and the desktop (`crewCeiling`). Past it Windows refuses the
 * task program's allocation, and the program fails or handles it as it
 * would at the commit limit; the app keeps the room it reserved. The app
 * stops, pauses and slows nothing itself.
 *
 * Windows reports each refusal on the crew job's port. A task is told once
 * per stretch of refusals, and again only after `HELD_QUIET_MS` without one.
 */

/** The app's own memory is read again this often, which may lower the ceiling. */
const RESERVE_REFRESH_MS = 60_000;
/** A reserve that grew by less than this leaves the limit as it is. */
const RESERVE_STEP_BYTES = 64 * 1024 * 1024;
/** Names this run of the app: its start time, which no later run repeats. */
const RUN = Date.now().toString(36);

type Kept = CrewMemoryEvent & { at: number };

export type WindowsCrewHost = {
  jobs: Pick<WindowsJobs, "openCrew" | "crewRefusals" | "crewTasks" | "members">;
  totalBytes: () => number;
  /** Each program's private memory, by its number; null when unreadable. */
  commits: () => Map<number, number> | null;
  /** The app's own programs, outside every task program's job. */
  appPids: (taskPids: ReadonlySet<number>) => number[] | null;
  now: () => number;
  run: string;
};

export class WindowsCrew {
  private ceiling: { reserveBytes: number; ceilingBytes: number } | undefined;
  private appMost = 0;
  private lastRefresh = 0;
  private readonly refusedAt = new Map<string, number>();
  private kept: Kept[] = [];
  private sequence = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly host: WindowsCrewHost = localHost(),
    private readonly onEvent?: (event: CrewMemoryEvent) => void,
  ) {}

  /** Makes the crew job at the ceiling for the app's memory now; false where Windows would not. */
  open(): boolean {
    const next = crewCeiling(this.host.totalBytes(), this.appMemory());
    if (!this.host.jobs.openCrew(next.ceilingBytes)) return false;
    this.ceiling = next;
    this.lastRefresh = this.host.now();
    return true;
  }

  start(): () => void {
    this.timer ??= setInterval(() => this.look(), CREW_MEMORY_INTERVAL_MS);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
    };
  }

  ceilingBytes(): number | undefined {
    return this.ceiling?.ceilingBytes;
  }

  /** What the load reading carries: the ceiling and the events of the last ten minutes. */
  reading(): { ceilingBytes: number; events: CrewMemoryEvent[] } | undefined {
    if (!this.ceiling) return undefined;
    const now = this.host.now();
    this.kept = this.kept.filter((event) => now - event.at <= CREW_EVENT_KEEP_MS);
    return {
      ceilingBytes: this.ceiling.ceilingBytes,
      events: this.kept
        .slice(-CREW_EVENTS_MAX)
        .map(({ at, ...event }) => ({ ...event, agoMs: Math.max(0, now - at) })),
    };
  }

  /** Reads the refusals Windows reported since the last look, and sizes the reserve again once a minute. */
  look(): void {
    const ceiling = this.ceiling;
    if (!ceiling) return;
    const now = this.host.now();
    const refused = this.host.jobs.crewRefusals();
    if (now - this.lastRefresh >= RESERVE_REFRESH_MS) {
      this.lastRefresh = now;
      this.refresh(ceiling);
    }
    if (refused.length === 0) return;
    const byTask = new Map<string, { task: CrewTask; pid: number }>();
    for (const refusal of refused) byTask.set(refusal.task.owner, refusal);
    const commits = this.host.commits();
    const members = this.host.jobs.members();
    const tasks = this.host.jobs.crewTasks();
    for (const [owner, { task }] of byTask) {
      const quietSince = this.refusedAt.get(owner);
      this.refusedAt.set(owner, now);
      if (quietSince !== undefined && now - quietSince <= HELD_QUIET_MS) continue;
      let memoryBytes = 0;
      for (const [leader, pids] of members ?? [])
        if (tasks.get(leader)?.owner === owner)
          for (const pid of pids) memoryBytes += commits?.get(pid) ?? 0;
      this.keep({
        taskId: owner,
        kind: "held",
        refused: true,
        ...(task.label === undefined ? {} : { program: task.label.slice(0, 200) }),
        memoryBytes,
        ceilingBytes: this.ceiling?.ceilingBytes ?? ceiling.ceilingBytes,
      });
    }
  }

  /** The app's most private memory so far, outside every task program's job. */
  private appMemory(): number {
    const tasks = this.host.jobs.crewTasks();
    const taskPids = new Set<number>();
    for (const [leader, pids] of this.host.jobs.members() ?? [])
      if (tasks.has(leader)) for (const pid of pids) taskPids.add(pid);
    const commits = this.host.commits();
    const app = this.host.appPids(taskPids);
    if (commits && app) {
      let bytes = 0;
      for (const pid of app) bytes += commits.get(pid) ?? 0;
      this.appMost = Math.max(this.appMost, bytes);
    }
    return this.appMost;
  }

  /** Lowers the limit when the app has grown past what the reserve allowed for; never raises it. */
  private refresh(ceiling: { reserveBytes: number; ceilingBytes: number }): void {
    const next = crewCeiling(this.host.totalBytes(), this.appMemory());
    if (next.reserveBytes < ceiling.reserveBytes + RESERVE_STEP_BYTES) return;
    if (this.host.jobs.openCrew(next.ceilingBytes)) this.ceiling = next;
  }

  private keep(event: Omit<CrewMemoryEvent, "id" | "agoMs">): void {
    this.sequence += 1;
    const id = `${this.host.run}-${this.sequence}`;
    this.kept.push({ ...event, id, agoMs: 0, at: this.host.now() });
    this.onEvent?.({ ...event, id, agoMs: 0 });
  }
}

/** This process and every program it started, outside a task program's job. */
export function appProcesses(
  rows: readonly { pid: number; parent: number; bornMs?: number }[],
  root: number,
  taskPids: ReadonlySet<number>,
): number[] {
  const born = new Map(rows.map((row) => [row.pid, row.bornMs]));
  const children = new Map<number, number[]>();
  for (const row of rows) {
    // Windows keeps a program's parent number after the parent ends and may
    // give it to a newer program, which is then no parent of this one.
    const parentBorn = born.get(row.parent);
    if (parentBorn !== undefined && row.bornMs !== undefined && parentBorn > row.bornMs) continue;
    const list = children.get(row.parent);
    if (list) list.push(row.pid);
    else children.set(row.parent, [row.pid]);
  }
  const found: number[] = [];
  const seen = new Set<number>();
  const queue = rows.some((row) => row.pid === root) ? [root] : [];
  while (queue.length > 0) {
    const pid = queue.pop() as number;
    if (seen.has(pid) || taskPids.has(pid)) continue;
    seen.add(pid);
    found.push(pid);
    for (const child of children.get(pid) ?? []) queue.push(child);
  }
  return found;
}

function localHost(): WindowsCrewHost {
  return {
    jobs: windowsJobs,
    totalBytes: totalmem,
    commits: readWindowsCommits,
    appPids: (taskPids) => {
      const rows = readWindowsProcesses();
      return rows ? appProcesses(rows, process.pid, taskPids) : null;
    },
    now: Date.now,
    run: RUN,
  };
}

/** Starts the crew job and its watch; undefined where Windows would not make the crew job. */
export function startWindowsCrew():
  | {
      crew: () => LoadSnapshot["crew"];
      ceiling: () => number | undefined;
    }
  | undefined {
  const crew = new WindowsCrew();
  if (!crew.open()) return undefined;
  crew.start();
  return { crew: () => crew.reading(), ceiling: () => crew.ceilingBytes() };
}
