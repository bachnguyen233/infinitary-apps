import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMPTY_BATCH_RECORD } from "@shared/batches";
import type { DecisionOutcome, DecisionState } from "@shared/decisions";
import type { MergeReview } from "@shared/mergeReview";
import { expect, it, vi } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { gitRepo } from "../../../tests/helpers/crewHarnessGit";
import { deferred } from "../../../tests/helpers/deferred";
import { readingsNone } from "../../../tests/helpers/mergeReadings";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { combine } from "../batches/combine";
import { combined, toldRebuild } from "../batches/line";
import { homeCopiesOf } from "../computers/computers";
import { nativeServing } from "../decisions/decisionModel";
import type { MergeDirection } from "../decisions/mergeQuestion";
import { DecisionStore } from "../storage/decisionStore";
import { seedTask } from "../tasks/seedTask";
import { APP_GIT_IDENTITY } from "../workspace/git";
import { MergeDirections } from "./mergeDirections";

vi.mock("../utilityQos", async (original) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(original),
);
vi.setConfig({ testTimeout: 10_000 });

// The approved merge-offer rule: only metadata reaches the question, and an offered yes cannot survive a new head, direction revision or disabled use.
it("reads committed file counts, keeps the answer in the ledger and invalidates only its authority", async () => {
  const h = setup(fakeCrewmate(), { realWorkspace: true });
  const repo = gitRepo();
  try {
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo.dir, ...APP_GIT_IDENTITY, ...args], {
        encoding: "utf8",
      }).trim();
    const branch = "fix/meter";
    git("switch", "-c", branch);
    writeFileSync(join(repo.dir, "units.ts"), "export const unit = 'kWh';\n");
    git("add", "units.ts");
    git("commit", "-m", "Show the meter unit");
    const practice = git("rev-parse", "HEAD");
    const line = "export const initialMeterReading = 0;";
    writeFileSync(join(repo.dir, "meter.ts"), `${line}\n`);
    git("add", "meter.ts");
    git("commit", "-m", "fix: show the initial meter reading");
    const head = git("rev-parse", "HEAD");
    git("switch", "main");
    const project = (await h.repos.setup({ kind: "adopt", path: repo.dir, name: "meter" })).repo;
    h.repos.configure(project.id, {
      delivery: "queue-pr",
      origin: "https://github.com/sample/meter.git",
    });
    const task = seedTask(h.tasks, {
      id: "meter-reading",
      title: "Show the initial reading",
      status: "running",
      repoDir: repo.dir,
      repoId: project.id,
      branch,
    });
    h.tasks.delivery.recordChangeEvidence(task.id, { headSha: head });
    const record = () => h.tasks.get(task.id)!;
    const ledger = new DecisionStore(h.db);
    const d: MergeDirection = {
      id: "d-meter",
      text: "Merge changes limited to meter.ts.",
      revision: 1,
      origin: "captain-turn",
      heard: { from: "turn" },
      scope: project.id,
    };
    let applicable = [d];
    const states: DecisionState[] = [];
    const called = deferred<void>();
    const answer = deferred<void>();
    let choice = "merge:d:d-meter";
    let outcome: DecisionOutcome = "answered";
    let delayed = false;
    const owner = new MergeDirections(
      { ...h, copiesOf: () => homeCopiesOf(h.tasks, h.realWorkspace!) },
      {
        ledger,
        words: () => "Show the initial reading.",
        directions: () => applicable,
        models: {
          allowsUse: () => true,
          switchMark: () => 0,
          decide: async (_caller, state, questions) => {
            const readings = readingsNone(questions);
            if (readings) return readings;
            states.push(state);
            if (delayed) {
              called.resolve();
              await answer.promise;
            }
            const serving = nativeServing(questions, "meter-model");
            if (outcome === "failed") return serving.fail("provider").answers;
            return {
              merge: {
                value: outcome === "abstained" ? "unsure" : choice,
                outcome,
                version: serving.versions.merge!,
              },
            };
          },
        },
      },
    );
    const fork: MergeReview = {
      id: "outside-meter",
      kind: "github",
      host: "github.com",
      owner: "sample",
      name: "meter",
      number: 57,
      headSha: head,
      headRepo: "contributor/meter",
      branch,
      base: "main",
      method: "squash",
      title: "Show the initial reading",
      at: 1,
    };
    const own = record().delivery!;
    seedDelivery(h.tasks, task.id, { ...own, mergeReviews: [fork], checkTarget: fork });
    const card = { title: "Meter reading", body: "<p>Shows the initial reading.</p>" };
    for (const id of [undefined, fork.id])
      expect.soft(await owner.offer(record(), id, card)).toBeUndefined();
    expect(states).toHaveLength(0);
    seedDelivery(h.tasks, task.id, { ...own, mergeReviews: [], checkTarget: undefined });
    await owner.offer(record(), undefined, card);
    expect(JSON.parse(String(states.at(-1)!.facts.changed_files))).toEqual([
      { path: "meter.ts", status: "A", added: 1, deleted: 0 },
      { path: "units.ts", status: "A", added: 1, deleted: 0 },
    ]);
    h.repos.recordBatch(project.id, {
      ...EMPTY_BATCH_RECORD,
      rebuilds: [
        {
          taskId: task.id,
          head: git("rev-parse", "main"),
          on: practice,
          branch: "infinitary/practice/meter-units",
          practice: true,
          members: [{ taskId: "meter-units", head: practice }],
          at: 1,
        },
      ],
    });
    const receipt = await owner.offer(record(), undefined, {
      title: "Meter reading",
      body: "<p>Shows the initial reading.</p>",
    });
    expect(states).toHaveLength(2);
    expect(JSON.parse(String(states.at(-1)!.facts.changed_files))).toEqual([
      { path: "meter.ts", status: "A", added: 1, deleted: 0 },
    ]);
    expect(JSON.stringify(states.at(-1))).not.toContain(line);
    expect(receipt).toMatchObject({
      head,
      choice: "merge:d:d-meter",
      direction: { id: d.id, revision: 1 },
    });
    const activity = (row: number | undefined) =>
      h.tasks.timeline(task.id).find((e) => e.data?.mergeDecision === row && e.kind === "note");
    expect(activity(receipt?.row)?.text).toContain(head.slice(0, 12));
    expect(activity(receipt?.row)?.text).toContain("d:d-meter");
    expect(owner.current(record())).toEqual(receipt);
    // The batch can retry this exact approval after excluding it. A tell to rebuild is not a new head.
    const competing = "fix/resumed-reading";
    git("switch", "-c", competing, "main");
    writeFileSync(join(repo.dir, "meter.ts"), "export const initialMeterReading = null;\n");
    git("add", "meter.ts");
    git("commit", "-m", "Wait for a resumed meter reading");
    const first = {
      taskId: "resumed-reading",
      branch: competing,
      head: git("rev-parse", "HEAD"),
      title: "Wait for a resumed meter reading",
      body: "",
      at: 1,
    };
    git("switch", "main");
    const candidate = {
      taskId: task.id,
      branch,
      head,
      title: card.title,
      body: "",
      at: 2,
      approval: `offer-${receipt!.row}`,
      onBatch: { head: practice, members: [{ taskId: "meter-units", head: practice }] },
    };
    const at = Date.now();
    const result = await combine({
      repoDir: repo.dir,
      remote: repo.dir,
      defaultBranch: "main",
      changes: [first, candidate],
      at,
    });
    const excluded = combined(h.repos.get(project.id)!.batch!, result, {
      branch: "infinitary-batch/meter",
      at,
    });
    const told = toldRebuild(excluded, candidate, at + 1);
    h.repos.recordBatch(project.id, told.record);
    expect(told.record.leftOut).toMatchObject([
      {
        taskId: task.id,
        head,
        candidate: { approval: candidate.approval },
        rebuild: { head: result.head },
      },
    ]);
    expect(owner.current(record(), undefined, head)).toEqual(receipt);
    applicable = [];
    expect(owner.current(record())).toBeUndefined();
    const none = await owner.offer(record(), undefined, card);
    expect(activity(none?.row)?.text).toContain("No standing direction covers this merge");
    applicable = [d];
    choice = "ask:d:d-meter";
    const ask = await owner.offer(record(), undefined, card);
    expect(activity(ask?.row)?.text).toContain("Your direction d:d-meter leaves this merge to you");
    choice = "merge:d:d-meter";
    d.revision = 2;
    expect(owner.current(record())).toBeUndefined();
    const second = await owner.offer(record(), undefined, {
      title: "Meter reading",
      body: "<p>Shows the initial reading.</p>",
    });
    expect(second?.row).not.toBe(receipt?.row);
    h.tasks.delivery.recordChangeEvidence(task.id, { headSha: git("rev-parse", "main") });
    expect(owner.current(record())).toBeUndefined();
    h.tasks.delivery.recordChangeEvidence(task.id, { headSha: head });
    ledger.endMergeDecisions(Date.now());
    expect(owner.current(record())).toBeUndefined();

    const again = await owner.offer(record(), undefined, {
      title: "Meter reading",
      body: "<p>Shows the initial reading.</p>",
    });
    expect(again?.choice).toBe("merge:d:d-meter");
    const beforeRepeat = states.length;
    expect.soft((await owner.offer(record(), undefined, card))?.row).toBe(again?.row);
    expect.soft(states).toHaveLength(beforeRepeat);
    delayed = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const revised = { title: "Meter reading", body: "<p>Also changes the displayed units.</p>" };
    const pending = owner.offer(record(), undefined, revised);
    await called.promise;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(owner.current(record())).toBe("checking");
    await vi.advanceTimersByTimeAsync(1);
    const expired = await pending;
    expect(expired).toMatchObject({ choice: "unsure", head });
    expect(activity(expired?.row)?.text).toContain("could not tell");
    expect(activity(expired?.row)?.data?.head).toBe(head);
    answer.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(owner.current(record())).toEqual(expired);
    vi.useRealTimers();
    delayed = false;
    const afterTimeout = states.length;
    const recovered = await owner.offer(record(), undefined, revised);
    expect.soft(states).toHaveLength(afterTimeout + 1);
    expect.soft(recovered?.choice).toBe("merge:d:d-meter");

    outcome = "failed";
    const failure = await owner.offer(record(), undefined, card);
    expect(failure?.choice).toBe("unsure");
    const afterFailure = states.length;
    outcome = "abstained";
    const abstention = await owner.offer(record(), undefined, card);
    expect.soft(states).toHaveLength(afterFailure + 1);
    expect.soft(abstention?.row).not.toBe(failure?.row);
    expect.soft(abstention?.choice).toBe("unsure");
    outcome = "answered";
    expect.soft(await owner.offer(record(), undefined, card)).toEqual(abstention);
    expect.soft(states).toHaveLength(afterFailure + 1);
  } finally {
    vi.useRealTimers();
    repo.dispose();
  }
});
