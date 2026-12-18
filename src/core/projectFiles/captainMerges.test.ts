/**
 * Which merges count as the captain's for a file rule's text (INF-8221's
 * approved plan, the captain's file_changes answer: "At once when you merged
 * it; one Apply click otherwise"). The receipts come from the real task
 * record: a merge the captain's click approved, one the app made under the
 * project's autonomy, and a change discarded unmerged; and in a project that
 * lives only on the computer, a local land the captain's click sent and one
 * the app sent (INF-14971).
 */
import { expect, it } from "vitest";
import {
  HEAD as SETTLE_HEAD,
  settleWorld,
  standingApproval,
  TASK,
} from "../../../tests/helpers/settleHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { ChangeStore } from "../storage/changeStore";
import { openInMemoryDatabase } from "../storage/db";
import type { MergeAuthorization, TaskDelivery } from "../storage/taskRecords";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { seedProject } from "../workspace/seedProject";
import { captainMergeCommits } from "./captainMerges";

const CAPTAIN_SHA = "1".repeat(40);
const AUTONOMY_SHA = "2".repeat(40);
const LOCAL_SHA = "3".repeat(40);
const LOCAL_FROM = "4".repeat(40);
const APP_LANDED_SHA = "5".repeat(40);
const HEAD = "a".repeat(40);

function approval(issuer: MergeAuthorization["issuer"], number: number, sha: string) {
  return {
    version: 1,
    id: `approval-${number}`,
    generation: 1,
    issuer,
    at: 4_000,
    card: { id: `card-${number}`, offerId: "offer-1", actionId: "merge", interactionId: "click" },
    target: {
      repoId: "harbour",
      host: "github.com",
      owner: "octo",
      name: "harbour",
      prNumber: number,
      branch: `inf/task-${number}`,
      delivery: "direct-pr",
      method: "squash",
    },
    approvedHead: HEAD,
    lineage: [],
    proceedWithOpen: false,
    status: "standing",
    receipt: { head: HEAD, sha, at: 5_000 },
  } satisfies MergeAuthorization;
}

function delivery(number: number): Partial<TaskDelivery> {
  return {
    mode: "direct-pr",
    prNumber: number,
    prUrl: `https://github.com/octo/harbour/pull/${number}`,
    changeLabel: `#${number}`,
    headSha: HEAD,
    ci: "green",
    ciAt: 4_500,
  };
}

it("counts only merges the captain's click made, never the app's merge under autonomy or an unmerged change", () => {
  const db = openInMemoryDatabase();
  db.prepare(
    "INSERT INTO repos (id, path, name, added_at, setup_kind, origin, forge_kind, forge_host, delivery, autonomy, kind) VALUES ('harbour', '/fleet/harbour', 'harbour', 1, 'clone', 'https://github.com/octo/harbour.git', 'github', 'github.com', 'direct-pr', 0, 'project')",
  ).run();
  let now = 10_000;
  const tasks = new TaskService({ db, strict: true, now: () => (now += 1_000) });
  const seeded = [
    { id: "clicked", number: 11, merge: approval("captain", 11, CAPTAIN_SHA) },
    { id: "autonomous", number: 12, merge: approval("autonomy", 12, AUTONOMY_SHA) },
    { id: "discarded", number: 13 },
  ];
  for (const one of seeded) {
    seedTask(tasks, {
      id: one.id,
      title: `Change ${one.number}`,
      status: "idle",
      repoId: "harbour",
      branch: `inf/task-${one.number}`,
    });
    seedDelivery(tasks, one.id, {
      ...delivery(one.number),
      ...(one.merge ? { mergeAuthorization: one.merge } : {}),
    });
  }
  tasks.close("discarded", { status: "dropped", reason: "discarded", actor: "captain" });
  const changes = new ChangeStore(db).list();
  expect(changes.map((change) => change.receipt?.outcome ?? null).sort()).toEqual([
    "discarded",
    "merged",
    "merged",
  ]);
  expect(captainMergeCommits(changes, "harbour")).toEqual([{ sha: CAPTAIN_SHA }]);
  expect(captainMergeCommits(changes, "lighthouse")).toEqual([]);
});

it("counts a local land the captain's click sent, with the commits it brought, and never one the app sent", () => {
  const db = openInMemoryDatabase();
  seedProject(db, { id: "tideway", name: "tideway", path: "/fleet/tideway", setupKind: "adopt" });
  const tasks = new TaskService({ db, strict: true, now: () => 10_000 });
  const lands = [
    { id: "clicked", sha: LOCAL_SHA, landedBy: "captain" as const },
    { id: "autonomous", sha: APP_LANDED_SHA },
  ];
  for (const land of lands) {
    seedTask(tasks, {
      id: land.id,
      title: `Land ${land.id}`,
      status: "idle",
      repoId: "tideway",
      branch: `inf/${land.id}`,
    });
    seedDelivery(tasks, land.id, { mode: "local-only", headSha: land.sha });
    tasks.close(land.id, {
      status: "done",
      reason: "landed",
      actor: "firstmate",
      delivery: {
        landedMode: "fast-forward",
        landedHead: land.sha,
        mergedSha: land.sha,
        landedFrom: LOCAL_FROM,
        ...(land.landedBy ? { landedBy: land.landedBy } : {}),
      },
    });
  }
  const changes = new ChangeStore(db).list();
  expect(changes.map((change) => change.receipt?.outcome)).toEqual(["merged", "merged"]);
  expect(captainMergeCommits(changes, "tideway")).toEqual([{ sha: LOCAL_SHA, from: LOCAL_FROM }]);
});

// Intent: INF-14974, on a plain Git host the push the captain's merge card
// click sends counts as his, every commit from where the default branch
// stood to the head it left it at; the app's merge under autonomy still
// waits for Apply. Through the real settle, consumed approval and change
// record, from the receipt the merge answers.
it.each([
  { who: "the captain's click", issuer: "captain", actor: "captain", counted: true },
  { who: "the app under autonomy", issuer: "autonomy", actor: "app", counted: false },
] as const)(
  "a plain Git push $who sent names its whole range only when it is the captain's",
  async ({ issuer, actor, counted }) => {
    const world = settleWorld();
    world.live.autonomy = issuer === "autonomy";
    seedDelivery(world.tasks, TASK, { mergeAuthorization: standingApproval({ issuer }) });
    world.merge = async (guard) => {
      const refusal = guard?.beforeDispatch(SETTLE_HEAD);
      return refusal
        ? { ok: false, text: `Cannot merge: ${refusal}` }
        : {
            ok: true,
            text: "Merged on git.example.com.",
            receipt: { head: SETTLE_HEAD, sha: SETTLE_HEAD, from: LOCAL_FROM },
          };
    };

    if (actor === "captain") await world.settle.reportCardSettle(TASK, "merge-pr");
    else await world.kept.runMergeAuthorization(TASK);

    expect(world.tasks.get(TASK)).toMatchObject({ status: "done", closedReason: "merged" });
    const changes = new ChangeStore(world.db).list();
    expect(changes.find((change) => change.taskId === TASK)?.receipt).toMatchObject({
      outcome: "merged",
      sha: SETTLE_HEAD,
      from: LOCAL_FROM,
    });
    expect(captainMergeCommits(changes, "project")).toEqual(
      counted ? [{ sha: SETTLE_HEAD, from: LOCAL_FROM }] : [],
    );
  },
);
