import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Who holds a key to the endpoint (`docs/forge.md`, "Crew git through the
 * app"): a task's shell, a reader that only fetches (the first mate's
 * shells), or one operation of the app's own git. A key is 32 random bytes
 * in hex, written to a 0600 file in a 0700 folder; the shell is told the
 * file, never the key. Only the key's digest is kept in memory.
 */
export type KeyOwner =
  | { kind: "task"; taskId: string }
  | { kind: "fetch"; name: string }
  | { kind: "app"; refs: ReadonlySet<string> | "any"; operation: string };

type Held = { owner: KeyOwner; file: string; expires: number | undefined };

/** The variable a child's environment names its key file in; the shipped helper reads it. */
export const GIT_KEY_ENV = "INFINITARY_GIT_KEY";

/** The user name the helper gives with a key; the endpoint reads only the password. */
export const GIT_KEY_USER = "infinitary";

/** An operation of the app's own git ends well within this; its key stops opening anything then. */
export const APP_KEY_LIFETIME_MS = 6 * 60 * 60_000;

function digestOf(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export class GitKeys {
  private readonly byDigest = new Map<string, Held>();
  private readonly byName = new Map<string, string>();

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    // Keys a killed run left open nothing now; none of them may linger.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  private mint(owner: KeyOwner, expires?: number): { digest: string; file: string } {
    const key = randomBytes(32).toString("hex");
    const file = join(this.dir, `${randomBytes(9).toString("hex")}.key`);
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
    const digest = digestOf(key);
    this.byDigest.set(digest, { owner, file, expires });
    return { digest, file };
  }

  /** A task's key file, made once and kept while the task runs here. */
  task(taskId: string): string {
    return this.kept(`task:${taskId}`, { kind: "task", taskId });
  }

  /** A key that fetches and pushes nothing, kept until revoked by name. */
  fetchOnly(name: string): string {
    return this.kept(`fetch:${name}`, { kind: "fetch", name });
  }

  private kept(name: string, owner: KeyOwner): string {
    const known = this.byName.get(name);
    const held = known ? this.byDigest.get(known) : undefined;
    if (held) return held.file;
    const { digest, file } = this.mint(owner);
    this.byName.set(name, digest);
    return file;
  }

  /** A key for one operation of the app's own git; `done` closes it, and it closes by itself after `APP_KEY_LIFETIME_MS`. */
  operation(
    refs: ReadonlySet<string> | "any",
    operation: string,
  ): { file: string; done: () => void } {
    const { digest, file } = this.mint(
      { kind: "app", refs, operation },
      this.now() + APP_KEY_LIFETIME_MS,
    );
    return { file, done: () => this.drop(digest) };
  }

  /** Who holds this key now, or undefined for a key that opens nothing. */
  owner(key: string): KeyOwner | undefined {
    if (!/^[0-9a-f]{64}$/.test(key)) return undefined;
    const digest = digestOf(key);
    const held = this.byDigest.get(digest);
    if (!held) return undefined;
    if (held.expires !== undefined && held.expires <= this.now()) {
      this.drop(digest);
      return undefined;
    }
    return held.owner;
  }

  /** The task closed: its key opens nothing from now on, and its file goes. */
  revoke(taskId: string): void {
    this.revokeName(`task:${taskId}`);
  }

  revokeFetch(name: string): void {
    this.revokeName(`fetch:${name}`);
  }

  private revokeName(name: string): void {
    const digest = this.byName.get(name);
    if (!digest) return;
    this.byName.delete(name);
    this.drop(digest);
  }

  private drop(digest: string): void {
    const held = this.byDigest.get(digest);
    if (!held) return;
    this.byDigest.delete(digest);
    try {
      unlinkSync(held.file);
    } catch {
      // Already gone with the folder.
    }
  }

  close(): void {
    this.byDigest.clear();
    this.byName.clear();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
