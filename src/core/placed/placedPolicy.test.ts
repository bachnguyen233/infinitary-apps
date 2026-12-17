import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_POLICY } from "@shared/managedPolicy";
import { projectRunbookId } from "@shared/runbooks";
import { describe, expect, it, vi } from "vitest";
import {
  adoptHere,
  api,
  feed,
  gitProject,
  model,
  placedWorldHooks,
  world,
} from "../../../tests/helpers/placedWorld";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { CONTRACT_CHANGES } from "../connection/contractChanges";
import { type ProjectRunbookCards, ProjectRunbooks } from "../projectFiles/projectRunbooks";
import { Runbooks } from "../runbooks/runbooks";
import { openInMemoryDatabase } from "../storage/db";
import { SettingsStore } from "../storage/settingsStore";

const RUNBOOKS = join(__dirname, "../../../resources/runbooks");

/**
 * A task on a computer that runs work under an administrator's policy
 * (docs/managed-policy.md): the open it asks there carries the policy's skill
 * switches, and a computer too old to apply disableRepositorySkills holds the
 * task open for its update instead of serving the working copy's skills.
 */

// Integration budget as placedReach.test.ts: real git on both sides.
vi.setConfig({ testTimeout: 10_000 });
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

placedWorldHooks({ now: () => Date.now(), reset: () => {} });

describe("a placed task under an administrator's policy", () => {
  // The approved plan for organizations adopting the app: under
  // disableRepositorySkills no crew session serves a project's own skills, so
  // a computer whose version cannot leave them out runs no turn until updated.
  it("waits for a computer that cannot leave project skills out, then opens there with the switch once it is updated", async () => {
    const project = await gitProject();
    const older = CONTRACT_CHANGES.names.filter((name) => name !== "policy-skill-switches");
    const at = await world(() => project.forge(Buffer.alloc(0)), {
      changes: older,
      policyOf: () => ({ ...NO_POLICY, disableRepositorySkills: true }),
    });
    const home = at.home();
    const { repo } = await adoptHere(home.repos, project.home);
    model([{ text: "Made the footer blue." }]);
    const requests = api.requests.length;
    await at.start("t-policy", "Fix the footer.", repo.id);

    await expect
      .poll(() => feed(home))
      .toContain(
        "website waits for Infinitary on Mac mini to be updated. It carries on once Mac mini is.",
      );
    expect(api.requests.length).toBe(requests);
    expect(home.tasks.get("t-policy")).toMatchObject({ status: "active", activity: "idle" });
    expect(home.updateCards).toEqual([at.deviceId]);

    await at.restartComputer({ changes: CONTRACT_CHANGES.names });
    await expect.poll(() => home.tasks.get("t-policy")?.outcome).toBe("Made the footer blue.");
    expect(at.openedSpecs.at(-1)).toMatchObject({ noRepositorySkills: true });
    expect(JSON.stringify(api.requests.at(-1)?.body)).toContain(
      "an administrator's policy keeps its project skills out, so none are listed",
    );
  });

  it("opens with no switch when no policy is set", async () => {
    const project = await gitProject();
    const at = await world(() => project.forge(Buffer.alloc(0)));
    const home = at.home();
    const { repo } = await adoptHere(home.repos, project.home);
    model([{ text: "Made the footer blue." }]);
    await at.start("t-free", "Fix the footer.", repo.id);
    await expect.poll(() => home.tasks.get("t-free")?.outcome).toBe("Made the footer blue.");
    expect(at.openedSpecs.at(-1)).not.toHaveProperty("noRepositorySkills");
    expect(at.openedSpecs.at(-1)).not.toHaveProperty("noClaudePluginSkills");
    expect(JSON.stringify(api.requests.at(-1)?.body)).toContain("and lists its project skills");
  });

  // INF-11366's approved plan, part 5: the home serves a placed task's
  // runbooks under the locks that task's computer said, and names each one
  // it serves in the open, which is how that computer checks its own locks.
  it("serves a placed task's runbooks under its computer's locks and names them in the open", async () => {
    const project = await gitProject();
    let policy = NO_POLICY;
    const at = await world(() => project.forge(Buffer.alloc(0)), {
      runbooks: new Runbooks(RUNBOOKS, new SettingsStore(openInMemoryDatabase())),
      policyOf: () => policy,
    });
    const home = at.home();
    const { repo } = await adoptHere(home.repos, project.home);
    const served = () => at.openedSpecs.at(-1)?.runbooks?.map(({ id }) => id) ?? [];
    const skills = () => at.openedSpecs.at(-1)?.runbookSkills?.map(({ name }) => name) ?? [];

    // Without a policy the switches serve: Formal verification starts off.
    model([{ text: "Made the footer blue." }]);
    await at.start("t-switches", "Fix the footer.", repo.id);
    await expect.poll(() => home.tasks.get("t-switches")?.outcome).toBe("Made the footer blue.");
    expect(served()).toContain("lessons");
    expect(served()).not.toContain("formal-verification");
    expect(skills()).toContain("lessons");
    expect(skills()).not.toContain("formal-verification");

    policy = { ...NO_POLICY, runbooks: { "formal-verification": true, lessons: false } };
    model([{ text: "Made the header blue." }]);
    await at.start("t-locks", "Fix the header.", repo.id);
    await expect.poll(() => home.tasks.get("t-locks")?.outcome).toBe("Made the header blue.");
    expect(served()).toContain("formal-verification");
    expect(served()).not.toContain("lessons");
    expect(at.openedSpecs.at(-1)?.runbooks).toContainEqual({
      id: "formal-verification",
      source: "builtin",
    });
    expect(skills()).toContain("formal-verification");
    expect(skills()).not.toContain("lessons");
  });

  // INF-14675's approved plan, part 1 (INF-14682), done-when 6: a project's own runbook reaches a
  // work computer inside the task, named as the project's, and a computer whose app predates
  // project runbooks takes no turn of that task until it is updated.
  it("sends a project's own runbook with the task, and waits for a computer too old to hold one", async () => {
    const project = await gitProject();
    const runbooks = new Runbooks(RUNBOOKS, new SettingsStore(openInMemoryDatabase()));
    const at = await world(() => project.forge(Buffer.alloc(0)), {
      changes: CONTRACT_CHANGES.names.filter((name) => name !== "project-runbooks"),
      runbooks,
    });
    const home = at.home();
    const { repo } = await adoptHere(home.repos, project.home);
    const id = await addedRelease(runbooks, repo.id);
    model([{ text: "Made the footer blue." }]);
    const requests = api.requests.length;
    await at.start("t-release", "Fix the footer.", repo.id);

    await expect
      .poll(() => feed(home))
      .toContain(
        "website waits for Infinitary on Mac mini to be updated. It carries on once Mac mini is.",
      );
    expect(api.requests.length).toBe(requests);

    await at.restartComputer({ changes: CONTRACT_CHANGES.names });
    await expect.poll(() => home.tasks.get("t-release")?.outcome).toBe("Made the footer blue.");
    expect(at.openedSpecs.at(-1)?.runbooks).toContainEqual({ id, source: "project" });
    expect(JSON.stringify(api.requests.at(-1)?.body)).toContain("Tag each release from main.");
  });
});

/** A Release runbook read from a real commit and added as the captain's Add it adds it, serving `repoId`. */
async function addedRelease(runbooks: Runbooks, repoId: string): Promise<string> {
  const dir = scratchDir("infinitary-placed-runbook-");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
      { encoding: "utf8" },
    ).trim();
  git("init", "-q", "--initial-branch=main");
  const folder = join(dir, ".infinitary/runbooks/release");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "runbook.json"),
    JSON.stringify({
      id: "release",
      name: "Release",
      description: "How a release goes out.",
      crew: { file: "crew.md" },
    }),
  );
  writeFileSync(join(folder, "crew.md"), "Tag each release from main.");
  git("add", "-A");
  git("commit", "-q", "-m", "Add the release runbook");
  const repository = { id: repoId, name: "website", path: dir };
  const project = { id: "project-website", name: "website" };
  const projectRunbooks = new ProjectRunbooks({
    root: scratchDir("infinitary-placed-runbook-data-"),
    repository: (asked) => (asked === repoId ? repository : undefined),
    projectOf: (asked) => (asked === repoId ? project : undefined),
    now: () => Date.now(),
  });
  const cards: Parameters<ProjectRunbookCards["raise"]>[0][] = [];
  projectRunbooks.bindCards({
    raise: (card) => cards.push(card),
    withdraw: () => {},
    line: () => {},
  });
  runbooks.bindProjects(projectRunbooks, () => true);
  await projectRunbooks.read(repository, git("rev-parse", "HEAD"), async () => false);
  const id = projectRunbookId(repoId, "release");
  runbooks.set(id, true);
  const add = cards[0]?.actions.find((action) => action.id === "add");
  if (!add) throw new Error("The add card never came up.");
  await projectRunbooks.add(add.effect.arg);
  return id;
}
