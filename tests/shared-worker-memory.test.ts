import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { hostEnv } from "../src/core/hostEnv";
import type { FileRun } from "./fixtures/shared-worker-memory/record";
import { scratchDir } from "./helpers/scratchDirs";

/**
 * INF-15027: a worker the in-memory cohorts share across files (`isolate: false`) kept what
 * each file left, and on GitHub's hosted 4-core, 16 GB Ubuntu runner a unit group's three
 * workers grew to 2.6 to 6.4 GB each until the runner ran out of memory and lost the job.
 * Vitest's forks pool now replaces a shared worker whose resident memory passed `vmMemoryLimit`
 * before its next file (patches/vitest@4.1.12.patch). A run of the real Vitest over
 * `tests/fixtures/shared-worker-memory` shows it: two files keep 256 MiB each, four keep nothing.
 */

// One Vitest start: 1.2 s on Linux in a branch check; docs/test-cohorts.md holds the row.
vi.setConfig({ testTimeout: 10_000 });

const repoRoot = join(__dirname, "..");
const KEEP_BYTES = 256 * 1024 ** 2;
// Above a fresh fixture worker's 70 MiB on a Mac, below one that keeps 256 MiB.
const LIMIT_BYTES = 192 * 1024 ** 2;

function runFixture(): FileRun[] {
  const runs = scratchDir("infinitary-shared-worker-runs-");
  const env = hostEnv({
    TMPDIR: scratchDir("infinitary-shared-worker-tmp-"),
    INFINITARY_SHARED_WORKER_RUNS: runs,
    INFINITARY_SHARED_WORKER_KEEP: String(KEEP_BYTES),
    INFINITARY_SHARED_WORKER_LIMIT: String(LIMIT_BYTES),
  });
  // The fixture run is a Vitest of its own, not a worker of this one.
  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  delete env.INFINITARY_UNIT_TEMP_ROOT_OWNED;
  const run = spawnSync(
    process.execPath,
    [
      join(repoRoot, "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--config",
      join(__dirname, "fixtures", "shared-worker-memory", "vitest.config.ts"),
    ],
    { cwd: repoRoot, env, encoding: "utf8", timeout: 60_000 },
  );
  expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  return readFileSync(join(runs, "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as FileRun);
}

it("replaces a shared worker past its memory limit before its next file, and keeps sharing one below it", () => {
  const runs = runFixture();
  expect(runs.map((run) => run.file).sort()).toEqual([
    "a-keeps",
    "b-keeps",
    "c-light",
    "d-light",
    "e-light",
    "f-light",
  ]);
  const filesOf = (pid: number) => runs.filter((run) => run.pid === pid).map((run) => run.file);
  for (const kept of runs.filter((run) => run.file.endsWith("-keeps"))) {
    expect(kept.rss, kept.file).toBeGreaterThan(LIMIT_BYTES);
    expect(filesOf(kept.pid), `the worker that ran ${kept.file}`).toEqual([kept.file]);
  }
  const light = runs.filter((run) => run.file.endsWith("-light"));
  expect(
    Math.max(...light.map((run) => filesOf(run.pid).length)),
    JSON.stringify(light),
  ).toBeGreaterThan(1);
});
