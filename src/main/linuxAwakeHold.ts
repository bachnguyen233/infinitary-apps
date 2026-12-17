import { type ChildProcess, spawn } from "node:child_process";
import { findOnPath } from "@core/userBin";
import type { DesktopInhibitHold, DesktopInhibitor } from "./host/desktopSleepInhibit";

/**
 * How often a Linux hold is looked at again: a person signing in to the
 * desktop, or out of it, moves the hold between the desktop's block and
 * systemd's, and neither says so.
 */
export const LINUX_HOLD_LOOK_MS = 60_000;

/**
 * Staying awake on Linux (docs/helper.md, "Staying awake while it works").
 *
 * A desktop's idle sleep obeys only the blocks its own session service
 * keeps, so that service is asked first. Where none answers, as on a
 * computer working with no one signed in to its screen, the hold is
 * `systemd-inhibit --what=idle` around a `cat` reading this process's pipe:
 * when this process ends, crash included, the pipe closes, `cat` ends and
 * logind lets the hold go. It names idle alone, never sleep: a lock on sleep
 * would also refuse the person's own Suspend.
 *
 * The two are never held together: KDE reads a logind idle lock as keeping
 * the display on.
 */
export class LinuxHold {
  private readonly inhibit: string | undefined;
  private inhibitFailed = false;
  private child: ChildProcess | undefined;
  private desktopHold: DesktopInhibitHold | undefined;
  /** Whether a desktop took a block when last asked; unknown before the first answer. */
  private desktopTakes: boolean | undefined;
  private wanted = false;
  private looking = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly options: {
      desktop: DesktopInhibitor;
      /** The environment a child gets (`hostEnv`). */
      childEnv: () => NodeJS.ProcessEnv;
      words: { app: string; reason: string };
      /** Whether this computer can hold changed. */
      changed: () => void;
      log?: (line: string) => void;
    },
  ) {
    this.inhibit = findOnPath("systemd-inhibit", options.childEnv());
    // With no systemd-inhibit, only the desktop's answer says whether this
    // computer can hold, and its row shows that before any work starts.
    if (!this.inhibit) this.lookOn();
  }

  can(): boolean {
    return this.desktopTakes !== false || (this.inhibit !== undefined && !this.inhibitFailed);
  }

  start(): boolean {
    if (!this.can()) return false;
    this.wanted = true;
    this.lookOn();
    return true;
  }

  stop(): void {
    this.wanted = false;
    this.letInhibitGo();
    this.letDesktopGo();
    if (this.can()) this.stopLooking();
  }

  /** Looks now and each minute, until `stop` finds nothing left to look for. */
  private lookOn(): void {
    if (!this.timer) {
      this.timer = setInterval(() => void this.look(), LINUX_HOLD_LOOK_MS);
      this.timer.unref?.();
    }
    void this.look();
  }

  private stopLooking(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private async look(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    const could = this.can();
    try {
      const held = this.desktopHold;
      const stands = held ? await held.standing().catch(() => false) : false;
      // A stop may have let it go meanwhile, and a start wanted one again.
      if (stands && this.desktopHold === held) return;
      if (held && this.desktopHold === held) this.letDesktopGo();
      const taken = await this.options.desktop.take().catch((error: unknown) => {
        // Once, not at each look.
        if (this.desktopTakes !== false)
          // i18n-exempt: a log line
          this.options.log?.(`could not ask the desktop to stay awake: ${String(error)}`);
        return undefined;
      });
      this.desktopTakes = taken !== undefined;
      if (!this.wanted) void taken?.release();
      else if (taken) {
        this.desktopHold = taken;
        this.letInhibitGo();
      } else this.holdInhibit();
    } finally {
      this.looking = false;
      if (!this.wanted && this.can()) this.stopLooking();
      if (this.can() !== could) this.options.changed();
    }
  }

  private letDesktopGo(): void {
    const held = this.desktopHold;
    this.desktopHold = undefined;
    void held?.release().catch(() => {});
  }

  private letInhibitGo(): void {
    const held = this.child;
    this.child = undefined;
    held?.stdin?.end();
    held?.kill();
  }

  private holdInhibit(): void {
    if (!this.inhibit || this.inhibitFailed || this.child) return;
    const { app, reason } = this.options.words;
    const started = spawn(
      this.inhibit,
      ["--what=idle", `--who=${app}`, `--why=${reason}`, "--mode=block", "cat"],
      { env: this.options.childEnv(), stdio: ["pipe", "ignore", "pipe"] },
    );
    this.child = started;
    let said = "";
    started.stderr?.on("data", (chunk: Buffer) => {
      said = `${said}${chunk.toString()}`.slice(-2_000);
    });
    // A spawn that fails emits only "error"; one that starts and ends emits "exit".
    const ended = (why: string) => {
      if (this.child !== started) return;
      this.child = undefined;
      // Ended while still wanted: logind refused it or is not running here.
      const could = this.can();
      this.inhibitFailed = true;
      // i18n-exempt: a log line
      this.options.log?.(
        `systemd-inhibit ended (${why}) while holding: ${said.trim() || "no word"}`,
      );
      if (this.can() !== could) this.options.changed();
    };
    started.on("error", (error) => ended(error.message));
    started.on("exit", (code, signal) => ended(String(signal ?? code)));
  }
}
