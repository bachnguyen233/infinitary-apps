import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";

/** One file's run: which worker process ran it and that worker's resident memory as it ended. */
export type FileRun = { file: string; pid: number; rss: number };

/** What the files a worker ran left behind, kept for as long as the worker lives. */
const kept = globalThis as { keptByFiles?: Buffer[] };

/**
 * A fixture file's one test, which keeps `keepBytes` of written memory, as a file that leaves
 * data behind keeps it in a shared worker, and records the file's run in the folder the test names.
 */
export function runFile(file: string, keepBytes: number): void {
  it("runs", () => {
    // Filled, so every page is written and counts in the worker's resident memory.
    if (keepBytes > 0) kept.keptByFiles = [...(kept.keptByFiles ?? []), Buffer.alloc(keepBytes, 1)];
    expect(process.pid).toBeGreaterThan(0);
  });
  afterAll(() => {
    const run: FileRun = { file, pid: process.pid, rss: process.memoryUsage.rss() };
    appendFileSync(
      join(process.env.INFINITARY_SHARED_WORKER_RUNS ?? "", "runs.jsonl"),
      `${JSON.stringify(run)}\n`,
    );
  });
}
