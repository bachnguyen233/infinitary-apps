import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { prepareRecipient } from "./recipient";

/**
 * Intent: INF-13729's finding 3, which the captain chose to build: "The
 * receipt says how many files the run left in its private folder, and that
 * they were removed." The rule, over seeded random runs of a real /bin/sh
 * script that saves files as a crewmate's might (beside itself, in folders it
 * makes, beside its output, through links, over its own copy or a file
 * argument's):
 *
 * The count is exactly the files the run saved in its private folder, none
 * of those is left once the use ends, and every file it saved elsewhere stays
 * and is not counted.
 *
 * The expected number is the set of paths the generated steps touch, kept
 * here as the script is written; a budget of CASES /bin/sh runs.
 */
const SEED = 13729;
const CASES = 40;

function random(seed: number) {
  let state = seed;
  return (n: number) => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
}

const FOLDERS = [".", "stills", "stills/day one", "music", "../..", "../../out"];
const NAMES = ["still.png", "score .m4a", ".hidden", "stdout", "stills-2.png"];

type Run = { lines: string[]; left: Set<string>; kept: Set<string>; ends: "exit" | "signal" };

/** One script's steps, and which paths, from the script's own folder, they leave. */
function generate(next: (n: number) => number): Run {
  const lines = ['here=$(dirname "$0")', 'input="$1"', 'out="$2"'];
  const left = new Set<string>();
  const kept = new Set<string>();
  for (let step = next(8); step > 0; step -= 1) {
    const folder = FOLDERS[next(FOLDERS.length)] ?? ".";
    const name = NAMES[next(NAMES.length)] ?? "still.png";
    // The run's own output file, never a file it saved.
    if (folder === "../../out" && name === "stdout") continue;
    const path = `${folder}/${name}`;
    switch (next(7)) {
      case 0:
        lines.push(`mkdir -p "$here/empty-${step}/inner"`);
        break;
      case 1:
        // A link to a folder with a file inside: one entry, never followed.
        lines.push(`mkdir -p "$here/${folder}"`, `ln -sfn "$out" "$here/${folder}/link-${step}"`);
        left.add(`${folder}/link-${step}`);
        break;
      case 2:
        lines.push('chmod u+w "$0"', 'echo "# changed" >> "$0"');
        left.add("the script's copy");
        break;
      case 3:
        lines.push('chmod u+w "$input"', 'printf changed > "$input"');
        left.add("the file argument's copy");
        break;
      case 4:
        lines.push(`printf kept > "$out/${name}"`);
        kept.add(name);
        break;
      default:
        lines.push(`mkdir -p "$here/${folder}"`, `printf saved > "$here/${path}"`);
        left.add(path);
    }
  }
  const ends = next(4) === 0 ? "signal" : "exit";
  lines.push(ends === "signal" ? "kill -9 $$" : "exit 3");
  return { lines, left, kept, ends };
}

describe("the count of files a Secrets run leaves to be removed", () => {
  it("is every file saved in the private folder and no other, over seeded runs", {
    timeout: 60_000,
  }, async () => {
    const next = random(SEED);
    const seen = { none: 0, some: 0, signal: 0 };
    for (let index = 0; index < CASES; index += 1) {
      const run = generate(next);
      const root = realpathSync(scratchDir("secrets-files-left-"));
      const cwd = join(root, "project");
      const out = join(root, "kept");
      const runDir = join(root, "run");
      mkdirSync(cwd);
      mkdirSync(out);
      writeFileSync(join(out, "already-there"), "before");
      writeFileSync(join(cwd, "make.sh"), `${run.lines.join("\n")}\n`);
      writeFileSync(join(cwd, "prompt.txt"), "a quiet harbor");
      const recipient = await prepareRecipient(
        { argv: ["/bin/sh", "make.sh", "prompt.txt", out], cwd, env: { KEY: "image-key" } },
        runDir,
        "/usr/bin:/bin",
      );
      if ("refused" in recipient) throw new Error(`Refused: ${recipient.refused}`);
      const script = run.lines.join("\n");
      const ended = await recipient.launch(
        { KEY: Buffer.from("invented-image-key") },
        { PATH: "/usr/bin:/bin" },
        () => true,
      );
      const count = run.left.size > 0 ? { filesRemoved: run.left.size } : {};
      expect(ended, script).toEqual(
        // A signal's end also carries its reason (INF-7917's plan, part 2).
        run.ends === "signal"
          ? { signal: "SIGKILL", failure: { reason: "signal", signal: "SIGKILL" }, ...count }
          : { exitCode: 3, ...count },
      );
      await recipient.dispose();
      expect(readdirSync(dirname(runDir)).sort(), script).toEqual(["kept", "project"]);
      expect(readdirSync(out).sort(), script).toEqual(["already-there", ...run.kept].sort());
      expect(readFileSync(join(cwd, "prompt.txt"), "utf8"), script).toBe("a quiet harbor");
      seen[run.left.size > 0 ? "some" : "none"] += 1;
      if (run.ends === "signal") seen.signal += 1;
    }
    // The seed reaches runs that leave nothing, runs that leave files and runs a signal ends.
    expect(Math.min(seen.none, seen.some, seen.signal)).toBeGreaterThan(0);
  });
});
