/**
 * INF-8232's plan, part 3: "A typed task yes carries to the same work
 * through sameWorkLineage". Driven through the whole core, so the home's
 * wiring of the integrations' task yeses is what answers: the captain's
 * Allow for this task on one task's approval card lets the same call run on
 * the task that takes over its work once the first closed, and a follow-up
 * that task filed still asks.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fakeHost, quotaFixture } from "../../../tests/helpers/bootedCore";
import { addedNote, SAMPLE_NOTES } from "../../../tests/helpers/mcpStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type Core, startCore } from "../index";
import { catalogRefreshesSettled } from "../pi/modelRuntime";
import { seedTask } from "../tasks/seedTask";

// This file is not about the utility-QoS clamp, so what the product spawns
// runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

describe("a task's Allow for this task, through the home's integrations", () => {
  let userDataDir: string;
  let core: Core;

  beforeAll(async () => {
    userDataDir = scratchDir("infinitary-core-");
    process.env.PI_OFFLINE = "1";
    quotaFixture("infinitary-core-quota-", [
      {
        provider: "codex",
        label: "Codex",
        status: "ok",
        stale: false,
        windows: [{ id: "weekly", label: "weekly", percentRemaining: 62 }],
      },
    ]);
    core = await startCore(fakeHost(userDataDir).host);
  }, 60_000);

  afterAll(async () => {
    // Keep userData until the core has shut down and its background writes
    // have landed: removing it under a late write fails with ENOTEMPTY.
    await core?.dispose();
    await core?.services.workspace.poolSettled();
    await core?.services.workspace.deletionsSettled();
    await catalogRefreshesSettled();
    rmSync(userDataDir, { recursive: true, force: true });
    delete process.env.INFINITARY_QUOTA_FIXTURE_DIR;
  });

  it("lets the same call run on the task that takes over its work, and still asks for a follow-up", async () => {
    const notes = join(scratchDir("same-work-yes-"), "notes.json");
    writeFileSync(notes, JSON.stringify({ notes: SAMPLE_NOTES }));
    const runs = `'${process.execPath}' '${join(process.cwd(), "tests/helpers/mcpStandIn.ts")}' stdio modern '${notes}'`;
    await core.dispatch("inf:integrations:add", [{ name: "Kitchen notes", runs }]);
    const integrations = core.services.integrations;
    const row = integrations.view().integrations.find((entry) => entry.name === "Kitchen notes");
    if (!row) throw new Error("Missing the Kitchen notes row");
    const tasks = core.services.tasks;
    const given = seedTask(tasks, { id: "given", title: "Plan the week", status: "running" });
    const add = (taskId: string, text: string) =>
      integrations.call({ kind: "task", taskId }, row.id, "add_note", { text }, "Note the plan.");
    try {
      const asked = await add(given.id, "Buy bread");
      expect(asked.asking).toBeDefined();
      const sent = await integrations.sendAsk(given.id, asked.asking ?? "", "task");
      expect(sent.ok).toBe(true);

      const takeover = seedTask(tasks, { id: "takeover", title: "Carry it on", status: "running" });
      tasks.graph.link(given.id, takeover.id, "replaced-by", "firstmate");
      tasks.close(given.id, { status: "dropped", reason: "cancelled", actor: "firstmate" });
      const followUp = seedTask(tasks, { id: "follow-up", title: "Tidy up", status: "running" });
      tasks.graph.link(followUp.id, given.id, "discovered-from", "crewmate");

      const carried = await add(takeover.id, "Call the plumber");
      expect(carried.refused).toBeUndefined();
      expect(carried.text).toContain(addedNote(SAMPLE_NOTES.length + 2));
      const other = await add(followUp.id, "Water the plants");
      expect(other.asking).toBeDefined();
    } finally {
      await integrations.remove(row.id);
    }
  }, 30_000);
});
