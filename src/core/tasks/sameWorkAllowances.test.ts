/**
 * INF-8232's plan, part 3: "A typed task yes carries to the same work
 * through sameWorkLineage". A crewmate's Allow for this task, given on one
 * task, lets the same calls run on a takeover or stronger-model retry of
 * its work once that task closed, and never on a follow-up a merge filed
 * nor on the closed task itself.
 */
import { describe, expect, it } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import { sameWorkAllowances } from "./alreadyAllowed";
import { seedTask } from "./seedTask";
import { TaskService } from "./taskService";

const ALLOWANCE = {
  connection: "c-github",
  action: "write",
  signature: '["POST, PATCH, PUT or DELETE one path","changes"]',
  scope: "POST /repos/octo/meterbox",
  words: "adds and changes in octo/meterbox",
  mark: "",
  at: 46_000,
  card: "integration-ask-ia1",
};

describe("a task's Allow for this task carries to the same work", () => {
  it("reaches a takeover and a stronger-model retry once the task it was given on closes, never a follow-up", () => {
    let now = 50_000;
    const tasks = new TaskService({
      db: openInMemoryDatabase(),
      strict: true,
      now: () => (now += 1_000),
    });
    const given = seedTask(tasks, {
      id: "given",
      title: "File the meter issue",
      status: "running",
    });
    tasks.delivery.allowIntegration(given.id, ALLOWANCE);
    const takeover = seedTask(tasks, { id: "takeover", title: "Carry it on", status: "running" });
    tasks.graph.link(given.id, takeover.id, "replaced-by", "firstmate");
    tasks.close(given.id, { status: "dropped", reason: "cancelled", actor: "firstmate" });
    const retry = seedTask(tasks, {
      id: "retry",
      title: "Retry the carried work",
      status: "queued",
      shape: { kind: "fix", escalate_from: takeover.key },
    });
    const followUp = seedTask(tasks, { id: "follow-up", title: "Tidy the copy", status: "queued" });
    tasks.graph.link(followUp.id, given.id, "discovered-from", "crewmate");

    const scopes = (id: string) => sameWorkAllowances(tasks, id).map((kept) => kept.scope);
    expect(scopes(takeover.id)).toEqual(["POST /repos/octo/meterbox"]);
    expect(scopes(retry.id)).toEqual(["POST /repos/octo/meterbox"]);
    expect(scopes(followUp.id)).toEqual([]);
    expect(scopes(given.id)).toEqual([]);
  });
});
