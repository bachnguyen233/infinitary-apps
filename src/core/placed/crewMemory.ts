import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CrewMemoryEvent } from "@shared/load";
import {
  type CrewProgram,
  crewGroups,
  crewPrograms,
  forgetCrewProgram,
  ownerWord,
  refreshCrewCeiling,
  scopeFolder,
} from "../crewGroups";
import { hostEnv } from "../hostEnv";

/**
 * Watches the crew's groups for the kernel holding or stopping a task's
 * programs (#480, INF-11789's plan, part 2), and keeps what it saw for the
 * computer's load reading, which carries it to the home (`CrewMemoryNotices`).
 * It reads only what the kernel counts in each group's files; it stops,
 * pauses and slows nothing itself.
 *
 * - Stopped: a task's slice counts a new `oom_kill` in `memory.events`. The
 *   slice outlives its programs' scopes, so a stop is counted even when the
 *   program was its scope's only one. The program named is the one whose own
 *   scope counted it, else one whose scope ended since the last look, else
 *   the task's largest.
 * - Held: the crew slice counts new `high` events, the kernel slowing the
 *   crew at 90% of its ceiling, and a task's programs stalled on memory for at
 *   least `HELD_STALL_US` of the look's interval (`memory.pressure`). A task
 *   is told once per stretch of holding, and again only after `HELD_QUIET_MS`
 *   without it.
 * - Stopped by systemd-oomd: where it watches the person's systemd for memory
 *   pressure (Ubuntu's default), it stops a whole scope without the kernel
 *   counting an `oom_kill` anywhere (#759). Its one trace is a line in the
 *   person's journal, so when a program's scope ends the watch asks the
 *   journal whether systemd-oomd stopped it (`oomdStopped`).
 */

export const CREW_MEMORY_INTERVAL_MS = 5_000;
/** A task stalled on memory for at least this long within one look is held. */
export const HELD_STALL_US = 500_000;
/** How long a task goes without being held before a new hold is news again. */
export const HELD_QUIET_MS = 120_000;
/** How long an event stays in the readings, so a home that missed a few still reads it. */
export const CREW_EVENT_KEEP_MS = 10 * 60_000;
/** The app's peak is read again this often, which may lower the ceiling. */
export const RESERVE_REFRESH_MS = 60_000;
/** systemd's message id for "systemd-oomd killed some process(es) in this unit". */
export const OOMD_KILL_MESSAGE = "d989611b15e44c9dbf31e3c81256e4ed";
/** The most events one reading carries, newest kept (`crewMemoryEventSchema`). */
export const CREW_EVENTS_MAX = 200;

export type CrewFiles = {
  read: (path: string) => string | undefined;
  /** The folder names directly inside `path`; empty when it cannot be read. */
  folders: (path: string) => string[];
};

const localFiles: CrewFiles = {
  read: (path) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  folders: (path) => {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
};

/** One counter from a `memory.events` file; 0 when absent. */
export function memoryEvent(text: string | undefined, name: string): number {
  const match = text?.match(new RegExp(`^${name} (\\d+)$`, "m"));
  return match ? Number(match[1]) : 0;
}

/** The `some` stall total, in microseconds, from a `memory.pressure` file. */
export function stalledUs(text: string | undefined): number {
  const match = text?.match(/^some .*total=(\d+)$/m);
  return match ? Number(match[1]) : 0;
}

const wholeNumber = (text: string | undefined): number => {
  const value = Number(text?.trim());
  return Number.isFinite(value) && value >= 0 ? value : 0;
};

type TaskLook = { kills: number; stalled: number; memory: number };
type Kept = CrewMemoryEvent & { at: number };

export class CrewMemory {
  /** Each task slice's last look, by its folder name, whether or not its task is known yet. */
  private readonly slices = new Map<string, TaskLook>();
  private looked = false;
  private readonly programs = new Map<string, { kills: number; memory: number }>();
  private crewHigh: number | undefined;
  private readonly heldUntil = new Map<string, number>();
  /** Each slice's task, by the word in its name, kept after its programs end. */
  private readonly owners = new Map<string, string>();
  private kept: Kept[] = [];
  private sequence = 0;
  private lastRefresh = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly options: {
      files?: CrewFiles;
      now?: () => number;
      /** Names this run of the app, so two runs' events never share an id. */
      run?: string;
      programs?: () => CrewProgram[];
      forget?: (unit: string) => void;
      groups?: typeof crewGroups;
      refresh?: () => unknown;
      /** Which of these ended scopes systemd-oomd stopped, from the person's journal. */
      oomdStopped?: (units: string[], runtimeDir: string) => Promise<string[]>;
      /** Hears each new event as it is kept. */
      onEvent?: (event: CrewMemoryEvent) => void;
    } = {},
  ) {}

  private get files(): CrewFiles {
    return this.options.files ?? localFiles;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  start(): () => void {
    this.timer ??= setInterval(() => void this.look(), CREW_MEMORY_INTERVAL_MS);
    this.timer.unref?.();
    return () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
    };
  }

  /** What the load reading carries: the ceiling and the events of the last ten minutes. */
  reading(): { ceilingBytes: number; events: CrewMemoryEvent[] } | undefined {
    const groups = (this.options.groups ?? crewGroups)();
    if (groups.kind !== "on") return undefined;
    const now = this.now();
    this.kept = this.kept.filter((event) => now - event.at <= CREW_EVENT_KEEP_MS);
    return {
      ceilingBytes: groups.ceilingBytes,
      events: this.kept
        .slice(-CREW_EVENTS_MAX)
        .map(({ at, ...event }) => ({ ...event, agoMs: Math.max(0, now - at) })),
    };
  }

  /** One look at every group's files; settles once the journal has answered for scopes that ended. */
  async look(): Promise<void> {
    const groups = (this.options.groups ?? crewGroups)();
    if (groups.kind !== "on") return;
    const now = this.now();
    if (now - this.lastRefresh >= RESERVE_REFRESH_MS) {
      this.lastRefresh = now;
      void (this.options.refresh ?? refreshCrewCeiling)();
    }
    const { read } = this.files;
    const launched = (this.options.programs ?? crewPrograms)();
    // Each program's own scope, before its task's slice is read.
    const scopes = new Map<string, { program: CrewProgram; kills: number; memory: number }>();
    for (const program of launched) {
      this.owners.set(ownerWord(program.owner), program.owner);
      const folder = scopeFolder(groups.crewFolder, program);
      const events = read(join(folder, "memory.events"));
      if (events === undefined) continue;
      const kills = memoryEvent(events, "oom_kill");
      const memory = Math.max(
        wholeNumber(read(join(folder, "memory.current"))),
        this.programs.get(program.unit)?.memory ?? 0,
      );
      scopes.set(program.unit, { program, kills, memory });
    }
    const high = memoryEvent(read(join(groups.crewFolder, "memory.events")), "high");
    const crewHeld = this.crewHigh !== undefined && high > this.crewHigh;
    this.crewHigh = high;
    for (const name of this.files.folders(groups.crewFolder)) {
      if (!name.endsWith(".slice")) continue;
      const folder = join(groups.crewFolder, name);
      const look: TaskLook = {
        kills: memoryEvent(read(join(folder, "memory.events")), "oom_kill"),
        stalled: stalledUs(read(join(folder, "memory.pressure"))),
        memory: wholeNumber(read(join(folder, "memory.current"))),
      };
      const before = this.slices.get(name);
      this.slices.set(name, look);
      // The person's systemd keeps an emptied task slice and its counts until
      // they log out, so every slice is read from the first look on, its task
      // known or not: what one held when this watch began, such as stops
      // before the app restarted, is never news. A slice first seen later
      // counts every stop it holds.
      const owner = ownerOfSlice(name, this.owners);
      if (owner === undefined) continue;
      const kills = look.kills - (before?.kills ?? (this.looked ? 0 : look.kills));
      const own = launched.filter((program) => program.owner === owner);
      if (kills > 0) {
        const named =
          own.find((program) => {
            const scope = scopes.get(program.unit);
            return scope && scope.kills > (this.programs.get(program.unit)?.kills ?? 0);
          }) ??
          largest(
            own.filter((program) => !scopes.has(program.unit)),
            (program) => this.programs.get(program.unit)?.memory ?? 0,
          ) ??
          largest(own, (program) => scopes.get(program.unit)?.memory ?? 0);
        const memory = named
          ? (scopes.get(named.unit)?.memory ?? this.programs.get(named.unit)?.memory ?? 0)
          : look.memory;
        this.keep({
          taskId: owner,
          kind: "stopped",
          ...(named ? { program: named.program } : {}),
          memoryBytes: memory,
          ceilingBytes: groups.ceilingBytes,
        });
      }
      const stall = before ? look.stalled - before.stalled : 0;
      if (crewHeld && stall >= HELD_STALL_US) {
        const quietSince = this.heldUntil.get(owner);
        if (quietSince === undefined || now - quietSince > HELD_QUIET_MS) {
          const named = largest(
            own.filter((program) => scopes.has(program.unit)),
            (program) => scopes.get(program.unit)?.memory ?? 0,
          );
          this.keep({
            taskId: owner,
            kind: "held",
            ...(named ? { program: named.program } : {}),
            memoryBytes: look.memory,
            ceilingBytes: groups.ceilingBytes,
          });
        }
        this.heldUntil.set(owner, now);
      }
    }
    this.looked = true;
    // A program whose scope is gone has had its look; one that never had a
    // scope to read is forgotten once a look has passed since its start.
    const ended: { program: CrewProgram; memory: number }[] = [];
    for (const program of launched) {
      if (scopes.has(program.unit)) continue;
      const last = this.programs.get(program.unit);
      if (!last && now - program.started < CREW_MEMORY_INTERVAL_MS * 2) continue;
      if (last) ended.push({ program, memory: last.memory });
      this.programs.delete(program.unit);
      (this.options.forget ?? forgetCrewProgram)(program.unit);
    }
    for (const [unit, scope] of scopes)
      this.programs.set(unit, { kills: scope.kills, memory: scope.memory });
    if (ended.length === 0) return;
    const stopped = new Set(
      await (this.options.oomdStopped ?? journalOomdStopped)(
        ended.map(({ program }) => `${program.unit}.scope`),
        groups.runtimeDir,
      ).catch(() => []),
    );
    for (const { program, memory } of ended) {
      if (!stopped.has(`${program.unit}.scope`)) continue;
      this.keep({
        taskId: program.owner,
        kind: "stopped",
        program: program.program,
        memoryBytes: memory,
        ceilingBytes: groups.ceilingBytes,
      });
    }
  }

  private keep(event: Omit<CrewMemoryEvent, "id" | "agoMs">): void {
    this.sequence += 1;
    const id = `${this.options.run ?? RUN}-${this.sequence}`;
    this.kept.push({ ...event, id, agoMs: 0, at: this.now() });
    this.options.onEvent?.({ ...event, id, agoMs: 0 });
  }
}

/**
 * The scopes among `units` the person's journal says systemd-oomd stopped in
 * the last ten minutes. Answers none where the journal cannot be read.
 */
function journalOomdStopped(units: string[], runtimeDir: string): Promise<string[]> {
  const wanted = new Set(units);
  return new Promise((resolve) => {
    execFile(
      "journalctl",
      ["--user", "--quiet", "--output=json", "--since=-10min", `MESSAGE_ID=${OOMD_KILL_MESSAGE}`],
      {
        env: { ...hostEnv(), XDG_RUNTIME_DIR: runtimeDir },
        timeout: 10_000,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      },
      (_error, stdout) =>
        resolve(oomdStoppedUnits(stdout ?? "").filter((unit) => wanted.has(unit))),
    );
  });
}

/** The units named in `journalctl --output=json` lines of systemd-oomd stops. */
export function oomdStoppedUnits(json: string): string[] {
  const units: string[] = [];
  for (const line of json.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { MESSAGE_ID?: unknown; USER_UNIT?: unknown };
      if (entry.MESSAGE_ID === OOMD_KILL_MESSAGE && typeof entry.USER_UNIT === "string")
        units.push(entry.USER_UNIT);
    } catch {
      // A line cut off at the buffer's end names nothing.
    }
  }
  return units;
}

/** Names this run of the app: its start time, which no later run repeats. */
const RUN = Date.now().toString(36);

function largest<T>(items: readonly T[], size: (item: T) => number): T | undefined {
  let best: T | undefined;
  for (const item of items) if (!best || size(item) > size(best)) best = item;
  return best;
}

/** The task a slice folder belongs to, by the word in its name. */
function ownerOfSlice(name: string, owners: ReadonlyMap<string, string>): string | undefined {
  if (!name.startsWith("infinitary-crew-") || !name.endsWith(".slice")) return undefined;
  return owners.get(name.slice("infinitary-crew-".length, -".slice".length));
}
