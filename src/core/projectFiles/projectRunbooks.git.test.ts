/**
 * Runbooks a repository's own `.infinitary/runbooks/` folder brings, read
 * from real git by the real reader into the real `Runbooks` serving
 * (INF-14675's approved plan, part 1; docs/project-files.md, "Runbooks").
 * The plan's rules, each checked over seeded or bounded cases:
 *
 * - Only approved versions serve: the version the captain's Add it showed,
 *   one every commit to which landed through a merge the captain clicked,
 *   or one the captain applied.
 * - No file in the folder turns a runbook on, widens what the app does for
 *   it, or serves under another runbook's id.
 * - A runbook reaches only tasks of the project its repository is in,
 *   through adds, moves and removals.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Scheduler } from "@core/orchestrator/scheduler";
import { Runbooks } from "@core/runbooks/runbooks";
import { ScheduleStore } from "@core/storage/scheduleStore";
import { SettingsStore } from "@core/storage/settingsStore";
import type { PolicyLocks } from "@shared/managedPolicy";
import type { ProjectFileFault } from "@shared/projectFiles";
import { projectRunbookId, type RunbookFacts } from "@shared/runbooks";
import { afterEach, describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { pickFrom, seededRandom } from "../../../tests/helpers/seededRandom";
import { ProjectFileRules } from "./projectFileRules";
import {
  type ProjectRunbookCards,
  ProjectRunbooks,
  type ProjectRunbooksOptions,
} from "./projectRunbooks";
import { listRunbookFolders, PROJECT_RUNBOOK_FOLDERS, writeRunbookTree } from "./runbookFolders";

const BUILTINS = join(process.cwd(), "resources/runbooks");
const NOW = Date.parse("2026-12-01T12:00:00Z");
/** `Runbooks`' own defaults, in order, for its arguments before the policy's locks. */
const DEFAULTS = [undefined, undefined, undefined, undefined] as const;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function git(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
    { encoding: "utf8" },
  ).trim();
}

/** A repository on main with one empty commit, and the merges the captain clicked in it. */
function repository(id: string) {
  const dir = scratchDir(`infinitary-project-runbooks-${id}-`);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "--initial-branch=main");
  git(dir, "commit", "--allow-empty", "-m", "init");
  const captainMerges: string[] = [];
  let branches = 0;
  const write = (files: Record<string, string | null>) => {
    for (const [path, body] of Object.entries(files)) {
      const full = join(dir, path);
      if (body === null) rmSync(full, { force: true, recursive: true });
      else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, body);
      }
    }
    git(dir, "add", "-A");
  };
  return {
    id,
    dir,
    captainMerges,
    head: () => git(dir, "rev-parse", "main"),
    /** A commit straight on main: an autonomy merge, a teammate's push. */
    push(files: Record<string, string | null>) {
      write(files);
      git(dir, "commit", "--allow-empty", "-m", "change");
    },
    /** A squash merge the captain clicked: one commit on main, named by its receipt. */
    captainSquash(files: Record<string, string | null>) {
      write(files);
      git(dir, "commit", "--allow-empty", "-m", "squashed change");
      captainMerges.push(git(dir, "rev-parse", "HEAD"));
    },
    /** A merge commit the captain clicked, bringing in a branch of two commits. */
    captainMerge(first: Record<string, string | null>, second: Record<string, string | null>) {
      const branch = `topic-${branches++}`;
      git(dir, "checkout", "-q", "-b", branch);
      write(first);
      git(dir, "commit", "--allow-empty", "-m", "first");
      write(second);
      git(dir, "commit", "--allow-empty", "-m", "second");
      git(dir, "checkout", "-q", "main");
      git(dir, "merge", "-q", "--no-ff", "-m", "merge", branch);
      captainMerges.push(git(dir, "rev-parse", "HEAD"));
    },
  };
}
type Repository = ReturnType<typeof repository>;

/** A runbook folder's files: a manifest with a first-mate guide and one crew section served to every task. */
function runbookFiles(
  folder: string,
  words: { crew: string; guide?: string },
  manifest: Record<string, unknown> = {},
): Record<string, string> {
  const root = `.infinitary/runbooks/${folder}`;
  return {
    [`${root}/runbook.json`]: JSON.stringify({
      id: folder,
      name: folder.replace(/^./, (first) => first.toUpperCase()),
      description: `How ${folder} work goes.`,
      firstmate: "firstmate.md",
      firstmateWhen: `When ${folder} work comes up.`,
      crew: { file: "crew.md" },
      ...manifest,
    }),
    [`${root}/firstmate.md`]: words.guide ?? `Guide for ${folder}.`,
    [`${root}/crew.md`]: words.crew,
  };
}

/** A task's facts in a repository: every crew section with no selector serves it. */
function taskIn(repoId: string): RunbookFacts {
  return {
    kind: "implement",
    place: "project",
    delivery: "local-only",
    care: "standard",
    backend: "pi",
    project: repoId,
  };
}

/**
 * The real reader, project runbooks and runbooks over repositories in
 * projects; `projects` maps a repository to its project now, and `here`
 * holds the repositories still on the app.
 */
function world(repos: Repository[], projects: Map<string, string>) {
  const db = freshDatabase();
  cleanups.push(() => db.close());
  const here = new Set(repos.map((repo) => repo.id));
  const root = scratchDir("infinitary-project-runbooks-data-");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const projectOf = (repoId: string) => {
    const project = here.has(repoId) ? projects.get(repoId) : undefined;
    return project ? { id: project, key: project.toUpperCase(), name: project } : undefined;
  };
  const options: ProjectRunbooksOptions = {
    root,
    repository: (repoId) => {
      const repo = repos.find((one) => one.id === repoId);
      return repo && here.has(repoId) ? { id: repo.id, name: repo.id, path: repo.dir } : undefined;
    },
    projectOf: (repoId) => {
      const project = projectOf(repoId);
      return project && { id: project.id, name: project.name };
    },
    now: () => NOW,
  };
  const projectRunbooks = new ProjectRunbooks(options);
  const cards: Parameters<ProjectRunbookCards["raise"]>[0][] = [];
  const withdrawn: string[] = [];
  const lines: string[] = [];
  const host: ProjectRunbookCards = {
    raise: (card) => cards.push(card),
    withdraw: (id) => withdrawn.push(id),
    line: (text) => lines.push(text),
  };
  projectRunbooks.bindCards(host);
  let locks: PolicyLocks = {};
  const settings = new SettingsStore(db);
  const runbooks = new Runbooks(BUILTINS, settings, ...DEFAULTS, () => locks);
  projectRunbooks.bindBuiltins(
    runbooks.builtins().map(({ id, name }) => ({ id, name })),
    (id) => runbooks.projectMayReplace(id),
  );
  let allowed = true;
  runbooks.bindProjects(projectRunbooks, () => allowed);
  const scheduler = new Scheduler({
    store: new ScheduleStore(db),
    notify: () => null,
    broadcastEvent: () => {},
    now: () => NOW,
  });
  const reader = new ProjectFileRules({
    scheduler,
    repositories: () =>
      repos
        .filter((repo) => here.has(repo.id))
        .map((repo) => ({ id: repo.id, name: repo.id, path: repo.dir })),
    projectOf,
    head: async (dir) => git(dir, "rev-parse", "main"),
    captainMerges: (repoId) => repos.find((repo) => repo.id === repoId)?.captainMerges ?? [],
    notify: () => {},
    runbooks: projectRunbooks,
    now: () => NOW,
    zone: () => "America/Los_Angeles",
  });
  const read = (repo: Repository) => reader.read(repo.id, { fetch: false });
  /** The captain's click on the add card raised last for `id`: Add it, as the host op sends it. */
  const addIt = async (id: string, on = projectRunbooks) => {
    const card = cards.findLast((one) => one.id.endsWith(id.replace("@", "-")));
    const action = card?.actions.find((one) => one.id === "add");
    if (!action) throw new Error(`No add card for ${id}`);
    await on.add(action.effect.arg);
  };
  /** The app started again over the same data folder, with the cards it left up. */
  const restarted = () => {
    const again = new ProjectRunbooks(options);
    again.bindCards(host);
    return again;
  };
  const crewText = (repoId: string) => runbooks.crew(taskIn(repoId)).text;
  const servedIds = (repoId: string) => runbooks.crew(taskIn(repoId)).served.map((one) => one.id);
  const faults = (repo: Repository): ProjectFileFault[] =>
    reader.faults().find((one) => one.repoId === repo.id)?.faults ?? [];
  return {
    reader,
    runbooks,
    projectRunbooks,
    cards,
    withdrawn,
    lines,
    here,
    read,
    addIt,
    crewText,
    servedIds,
    faults,
    view: (id: string) => runbooks.list().find((book) => book.id === id),
    setAllowed: (next: boolean) => {
      allowed = next;
    },
    setLocks: (next: PolicyLocks) => {
      locks = next;
    },
    restarted,
    root,
  };
}

const RELEASE = runbookFiles("release", { crew: "Tag each release from main." });

describe("runbooks from a repository's own files", { timeout: 10_000 }, () => {
  // Plan, done-when 1: a default branch that adds the folder shows Release off, and nothing of it serves.
  it("arrives off under its project, and nothing of it serves", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const { read, view, crewText, runbooks } = world([repo], new Map([["harbour", "har"]]));
    await read(repo);
    const id = projectRunbookId("harbour", "release");
    expect(view(id)).toMatchObject({
      id,
      name: "Release",
      enabled: false,
      project: { id: "har", name: "har", repository: { id: "harbour" }, commit: repo.head() },
    });
    expect(view(id)?.source).toBeUndefined();
    expect(crewText("harbour")).not.toContain("Tag each release from main.");
    expect(runbooks.firstmate().text).not.toContain(id);
  });

  // Plan, done-when 2: the add card names the repository, commit and reach; after Add it, the crew of
  // that project's tasks alone is served, and the guide index lists it for that project.
  it("turns on only through the add card, then serves its own project's tasks alone", async () => {
    const harbour = repository("harbour");
    const lighthouse = repository("lighthouse");
    harbour.push(RELEASE);
    const w = world(
      [harbour, lighthouse],
      new Map([
        ["harbour", "Harbour"],
        ["lighthouse", "Lighthouse"],
      ]),
    );
    await w.read(harbour);
    await w.read(lighthouse);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    expect(w.view(id)).toMatchObject({ enabled: false, project: { asking: true } });
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
    const card = w.cards.at(-1);
    expect(card?.title).toBe("Add Release?");
    expect(card?.meta).toBe(`harbour ${harbour.head().slice(0, 12)}`);
    expect(card?.body).toContain(".infinitary/runbooks/release at");
    expect(card?.body).toContain("Your first mate's guides and the tasks of Harbour");
    await w.addIt(id);
    expect(w.view(id)).toMatchObject({ enabled: true });
    expect(w.crewText("harbour")).toContain("Tag each release from main.");
    expect(w.crewText("lighthouse")).not.toContain("Tag each release from main.");
    expect(w.runbooks.firstmate().text).toContain(
      `- ${id} (Release): for project Harbour; When release work comes up.`,
    );
    expect(w.runbooks.firstmateGuide(id).text).toBe("Guide for release.");
    expect(w.runbooks.crew(taskIn("harbour")).served).toContainEqual({ id, source: "project" });
  });

  // Plan, done-when 3: a captain-merged change reaches the next session with no click; a push outside
  // the app leaves the served text and waits for Apply, which moves it at the commit shown.
  it("takes a change the captain merged at once, and holds any other for Apply", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    await w.addIt(id);
    repo.captainSquash(runbookFiles("release", { crew: "Tag each release and write its notes." }));
    await w.read(repo);
    expect(w.crewText("harbour")).toContain("Tag each release and write its notes.");
    expect(w.view(id)?.project?.waiting).toBeUndefined();
    repo.push(runbookFiles("release", { crew: "Push every release straight to customers." }));
    await w.read(repo);
    expect(w.crewText("harbour")).toContain("Tag each release and write its notes.");
    expect(w.view(id)?.project?.waiting).toMatchObject({
      commit: repo.head(),
      files: [
        {
          path: ".infinitary/runbooks/release/crew.md",
          change: "edit",
          before: "Tag each release and write its notes.",
          after: "Push every release straight to customers.",
        },
      ],
    });
    await expect(w.reader.applyRunbook("harbour", id, "0".repeat(40))).rejects.toThrow(
      "The runbook changed since Settings showed it",
    );
    await w.reader.applyRunbook("harbour", id, repo.head());
    expect(w.crewText("harbour")).toContain("Push every release straight to customers.");
    expect(w.view(id)?.project?.waiting).toBeUndefined();
  });

  // Plan, done-when 2 and 3: Add it adds the version its card showed, so a change that landed while the
  // card was up waits for Apply at the next look, with no further commit.
  it("holds a change that landed while the add card was up for Apply", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    repo.push(runbookFiles("release", { crew: "Tag whatever is there." }));
    await w.read(repo);
    await w.addIt(id);
    expect(w.crewText("harbour")).toContain("Tag each release from main.");
    await w.read(repo);
    expect(w.view(id)?.project?.waiting?.commit).toBe(repo.head());
    expect(w.crewText("harbour")).not.toContain("Tag whatever is there.");
  });

  // Plan, done-when 2 and 5: the add card names the project it reaches, so one whose repository moved
  // while it was up adds nothing in the project it never named, and goes.
  it("adds nothing from a card whose repository moved to another project", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const projects = new Map([["harbour", "Harbour"]]);
    const w = world([repo], projects);
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    projects.set("harbour", "Lighthouse");
    await w.addIt(id);
    expect(w.view(id)).toMatchObject({ enabled: false, project: { id: "Lighthouse" } });
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
    w.runbooks.set(id, true);
    projects.set("harbour", "Harbour");
    const gone = w.withdrawn.length;
    await w.read(repo);
    expect(w.withdrawn).toHaveLength(gone + 1);
    expect(w.view(id)?.project?.asking).toBeUndefined();
  });

  // Plan, done-when 4: a manifest naming wakes is refused by name, and nothing in it serves.
  it("refuses a manifest naming wakes by name, and nothing in it can be added", async () => {
    const repo = repository("harbour");
    repo.push(
      runbookFiles("release", { crew: "Watch every comment." }, { wakes: ["pr-comments"] }),
    );
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    expect(w.faults(repo)).toContainEqual({
      kind: "unknown-key",
      path: ".infinitary/runbooks/release/runbook.json",
      key: "wakes",
    });
    const id = projectRunbookId("harbour", "release");
    expect(w.view(id)?.error).toBeTruthy();
    expect(() => w.runbooks.set(id, true)).toThrow();
    expect(w.cards).toHaveLength(0);
    expect(w.crewText("harbour")).not.toContain("Watch every comment.");
    expect(w.runbooks.wakes().size).toBe(0);
  });

  // Plan, done-when 5: removing the repository stops it at once; moving it arrives off in the other project.
  it("stops at once when its repository goes, and arrives off where it moves", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const projects = new Map([["harbour", "Harbour"]]);
    const w = world([repo], projects);
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    await w.addIt(id);
    projects.set("harbour", "Lighthouse");
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
    await w.read(repo);
    expect(w.view(id)).toMatchObject({ enabled: false, project: { id: "Lighthouse" } });
    expect(w.lines.at(-1)).toContain("moved with it and is off until you add it again");
    w.runbooks.set(id, true);
    expect(w.cards.at(-1)?.body).toContain("the tasks of Lighthouse");
    await w.addIt(id);
    expect(w.crewText("harbour")).toContain("Tag each release from main.");
    w.here.delete("harbour");
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
    w.reader.tick();
    expect(w.view(id)).toBeUndefined();
    expect(w.lines.at(-1)).toBe("removed the runbook from harbour");
    // Its switch went with it: the same repository added back arrives off, as new.
    w.here.add("harbour");
    await w.read(repo);
    expect(w.view(id)).toMatchObject({ enabled: false });
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
  });

  // The captain's stand_in answer on INF-14675 (in-place): `replaces` switches a built-in off
  // within its own project only, and the add card names it under Turns off.
  it("turns the built-in it replaces off for its own project's tasks alone", async () => {
    const harbour = repository("harbour");
    const lighthouse = repository("lighthouse");
    harbour.push(
      runbookFiles("house-naming", { crew: "Name commits our way." }, { replaces: "naming" }),
    );
    const w = world(
      [harbour, lighthouse],
      new Map([
        ["harbour", "Harbour"],
        ["lighthouse", "Lighthouse"],
      ]),
    );
    await w.read(harbour);
    const id = projectRunbookId("harbour", "house-naming");
    w.runbooks.set(id, true);
    expect(w.cards.at(-1)?.body).toContain("Turns off");
    expect(w.cards.at(-1)?.body).toContain("Only for the tasks of Harbour, while this is on.");
    await w.addIt(id);
    expect(w.servedIds("harbour")).toContain(id);
    expect(w.servedIds("harbour")).not.toContain("naming");
    expect(w.servedIds("lighthouse")).toContain("naming");
    expect(w.servedIds("lighthouse")).not.toContain(id);
    expect(w.runbooks.list().find((book) => book.id === "naming")?.enabled).toBe(true);
  });

  // docs/managed-policy.md, "The runbooks key": a runbook the policy keeps on serves whatever its switch
  // says, so a project's runbook neither turns it off nor says it does.
  it("leaves a built-in the policy keeps on serving beside the runbook that replaces it", async () => {
    const repo = repository("harbour");
    repo.push(
      runbookFiles("house-naming", { crew: "Name commits our way." }, { replaces: "naming" }),
    );
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    w.setLocks({ naming: true });
    await w.read(repo);
    const id = projectRunbookId("harbour", "house-naming");
    w.runbooks.set(id, true);
    expect(w.cards.at(-1)?.body).not.toContain("Turns off");
    await w.addIt(id);
    expect(w.servedIds("harbour")).toEqual(expect.arrayContaining(["naming", id]));
    expect(w.view(id)?.project?.replaces).toBeUndefined();
    expect(w.runbooks.firstmate().text).not.toContain("in place of naming");
    w.setLocks({});
    expect(w.servedIds("harbour")).not.toContain("naming");
    const there = { ...taskIn("harbour") };
    const under = w.runbooks.crew(there, { locks: { naming: true } }).served.map((one) => one.id);
    expect(under).toEqual(expect.arrayContaining(["naming", id]));
  });

  // Review of INF-14682 (F7): the add card outlives a restart, so its Add it still adds what it showed.
  it("adds from a card left up across a restart", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    const again = w.restarted();
    expect(again.repositories()).toEqual(["harbour"]);
    await w.addIt(id, again);
    expect(again.serving().map((one) => one.id)).toEqual([id]);
    expect(w.restarted().serving()[0]?.manifest.name).toBe("Release");
  });

  // Review of INF-14682 (F9): a repository that leaves while git answers leaves none of its files behind.
  it("keeps no copy of a repository that left while it was read", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    const reading = w.projectRunbooks.read(
      { id: "harbour", name: "harbour", path: repo.dir },
      repo.head(),
      async () => false,
    );
    w.here.delete("harbour");
    w.projectRunbooks.repositoryGone("harbour");
    await reading;
    expect(existsSync(join(w.root, "read", "harbour"))).toBe(false);
  });

  // Review of INF-14682 (F6): a repository brings only so many runbooks, and one already added keeps its place.
  it("faults each folder past the most a repository may bring, never one already added", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    await w.addIt(id);
    const names = Array.from({ length: PROJECT_RUNBOOK_FOLDERS }, (_, at) => `a${10 + at}`);
    repo.push(Object.assign({}, ...names.map((name) => runbookFiles(name, { crew: name }))));
    await w.read(repo);
    expect(w.view(id)).toMatchObject({ enabled: true });
    expect(w.view(id)?.project?.waiting).toBeUndefined();
    expect(w.runbooks.list().filter((book) => book.project)).toHaveLength(PROJECT_RUNBOOK_FOLDERS);
    expect(w.faults(repo)).toEqual([
      { kind: "unknown-file", path: `.infinitary/runbooks/${names.at(-1)}` },
    ]);
  });

  // docs/managed-policy.md: `disableRepositorySkills` serves no project runbook, and its row says why.
  it("serves none under the administrator's disableRepositorySkills", async () => {
    const repo = repository("harbour");
    repo.push(RELEASE);
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    await w.read(repo);
    const id = projectRunbookId("harbour", "release");
    w.runbooks.set(id, true);
    await w.addIt(id);
    w.setAllowed(false);
    expect(w.crewText("harbour")).not.toContain("Tag each release from main.");
    expect(w.view(id)).toMatchObject({ enabled: false, project: { policyOff: true } });
    expect(() => w.runbooks.set(id, true)).toThrow("turned off runbooks from your projects");
    w.setAllowed(true);
    expect(w.runbooks.crew(taskIn("harbour"), { repository: false }).text).not.toContain(
      "Tag each release from main.",
    );
  });
});

describe("only approved versions serve", () => {
  // Formal rule 1 (INF-14675's plan): over seeded histories of captain merges, outside pushes,
  // reads and Applies, the served crew text is always the version the model says the captain
  // approved: the one added, one reached only through captain merges, or one applied.
  it("serves exactly the approved version across seeded commit histories", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const next = seededRandom(seed);
      const repo = repository(`harbour${seed}`);
      repo.push(runbookFiles("release", { crew: "[[v0]]" }));
      const w = world([repo], new Map([[repo.id, "Harbour"]]));
      await w.read(repo);
      const id = projectRunbookId(repo.id, "release");
      w.runbooks.set(id, true);
      await w.addIt(id);
      let approved = "[[v0]]";
      const versions = new Set([approved]);
      // Whether any commit since the approved version changed the folder outside a captain merge.
      let outside = false;
      let head = "[[v0]]";
      for (let step = 0; step < 8; step++) {
        const move = pickFrom(next, ["push", "squash", "merge", "read", "apply"] as const);
        const text = `[[v${seed}.${step}]]`;
        versions.add(text);
        if (move === "push") {
          repo.push(runbookFiles("release", { crew: text }));
          head = text;
          outside = true;
        } else if (move === "squash") {
          repo.captainSquash(runbookFiles("release", { crew: text }));
          head = text;
        } else if (move === "merge") {
          const first = `[[v${seed}.${step}a]]`;
          versions.add(first);
          repo.captainMerge(
            runbookFiles("release", { crew: first }),
            runbookFiles("release", { crew: text }),
          );
          head = text;
        } else if (move === "read") {
          await w.read(repo);
          if (head === approved) outside = false;
          else if (!outside) approved = head;
        } else {
          await w.read(repo);
          if (head === approved) outside = false;
          else if (!outside) approved = head;
          const waiting = w.view(id)?.project?.waiting;
          if (waiting) {
            await w.reader.applyRunbook(repo.id, id, waiting.commit);
            approved = head;
            outside = false;
          }
        }
        const served = w.crewText(repo.id);
        const said = `seed ${seed}, step ${step} (${move})`;
        expect(served, said).toContain(approved);
        for (const version of versions)
          if (version !== approved) expect(served, said).not.toContain(version);
      }
    }
  }, 125_000);
});

describe("no file widens what a runbook may do", () => {
  const KEYS = [
    "startsOff",
    "projects",
    "wakes",
    "offers",
    "naming",
    "replaces",
    "panels",
    "skills",
    "author",
    "version",
    "id",
    "unknownKey",
  ] as const;
  const VALUES: Record<(typeof KEYS)[number], unknown[]> = {
    startsOff: [true],
    projects: [["lighthouse"], []],
    wakes: [["pr-comments"]],
    offers: [["batched-pull-requests"]],
    naming: [{ pattern: ".*", message: "anything" }],
    replaces: ["naming", "testing", "release", "not-a-runbook"],
    panels: [["board"]],
    skills: ["skills"],
    author: ["Someone else"],
    version: ["9.9.9"],
    id: ["release", "sequences", "release-two"],
    unknownKey: [true],
  };
  // Formal rule 2 (INF-14675's plan): a manifest naming any keys, in any values, never turns
  // the runbook on, never serves it under another id, and never brings a wake or a choice.
  it("never turns a runbook on, renames it or widens its reach, for seeded manifests", async () => {
    const repo = repository("harbour");
    const w = world([repo], new Map([["harbour", "Harbour"]]));
    const id = projectRunbookId("harbour", "release");
    const wakesBefore = [...w.runbooks.wakes()];
    const offersBefore = [...w.runbooks.offers()];
    const next = seededRandom(14675);
    for (let round = 0; round < 40; round++) {
      const manifest: Record<string, unknown> = {};
      for (const key of KEYS) if (next() < 0.3) manifest[key] = pickFrom(next, VALUES[key]);
      repo.push(runbookFiles("release", { crew: `round ${round}` }, manifest));
      await w.read(repo);
      const said = `round ${round}: ${JSON.stringify(manifest)}`;
      expect(w.view(id)?.enabled ?? false, said).toBe(false);
      const refused = ["startsOff", "projects", "wakes", "offers", "naming"].filter((key) =>
        Object.hasOwn(manifest, key),
      );
      for (const key of refused)
        expect(w.faults(repo), said).toContainEqual({
          kind: "unknown-key",
          path: ".infinitary/runbooks/release/runbook.json",
          key,
        });
      // The check stops at its first kind of fault, so a refused key may be the one named.
      if (manifest.id !== undefined && manifest.id !== "release")
        expect(w.faults(repo).length, said).toBeGreaterThan(0);
      if (manifest.id !== undefined && manifest.id !== "release" && refused.length === 0)
        expect(w.faults(repo), said).toContainEqual({
          kind: "invalid",
          path: ".infinitary/runbooks/release/runbook.json",
          field: "id",
        });
      const addable = w.faults(repo).length === 0;
      if (addable) {
        w.runbooks.set(id, true);
        await w.addIt(id);
        const served = w.runbooks.crew(taskIn("harbour")).served;
        expect(
          served.filter((one) => one.source === "project"),
          said,
        ).toEqual([{ id, source: "project" }]);
        const rows = w.runbooks.list();
        expect(
          rows.filter((book) => book.id === "release" || book.id === "release-two"),
          said,
        ).toEqual([]);
        expect(
          rows.filter((book) => book.id === "sequences"),
          said,
        ).toMatchObject([{ source: "builtin" }]);
        w.runbooks.set(id, false);
      } else expect(w.crewText("harbour"), said).not.toContain(`round ${round}`);
      expect([...w.runbooks.wakes()], said).toEqual(wakesBefore);
      expect([...w.runbooks.offers()], said).toEqual(offersBefore);
    }
  }, 35_000);
});

describe("a runbook reaches its own project alone", () => {
  // Formal rule 3 (INF-14675's plan): over every sequence of up to three steps - add, move or
  // remove a repository, then read - in a fleet of two repositories and two projects, a task
  // is served a project's runbook only when that runbook's repository is in the task's project
  // now and the captain added it there.
  it("holds through every bounded sequence of adds, moves and removals", async () => {
    const steps = ["add-a", "add-b", "move-a", "move-b", "remove-a", "remove-b"] as const;
    const sequences: (typeof steps)[number][][] = [[]];
    for (let length = 1; length <= 3; length++)
      for (const prefix of sequences.filter((one) => one.length === length - 1))
        for (const step of steps)
          if (
            // A step on a removed repository is the shorter sequence again, already walked.
            !prefix.includes(`remove-${step.slice(-1)}` as (typeof steps)[number]) &&
            // Alpha in P and bravo in Q mirror each other, so a sequence opening on bravo is
            // one opening on alpha with the names swapped.
            !(prefix.length === 0 && step.endsWith("-b"))
          )
            sequences.push([...prefix, step]);
    const a = repository("alpha");
    const b = repository("bravo");
    a.push(runbookFiles("release", { crew: "alpha's release" }));
    b.push(runbookFiles("release", { crew: "bravo's release" }));
    for (const sequence of sequences) {
      const projects = new Map([
        ["alpha", "P"],
        ["bravo", "Q"],
      ]);
      const w = world([a, b], projects);
      await w.read(a);
      await w.read(b);
      // Where the captain added each repository's runbook, as the model keeps it.
      const addedIn = new Map<string, string>();
      for (const step of sequence) {
        const repo = step.endsWith("-a") ? a : b;
        if (step.startsWith("add") && w.here.has(repo.id)) {
          const id = projectRunbookId(repo.id, "release");
          w.runbooks.set(id, true);
          await w.addIt(id);
          addedIn.set(repo.id, projects.get(repo.id) as string);
        } else if (step.startsWith("move")) {
          projects.set(repo.id, projects.get(repo.id) === "P" ? "Q" : "P");
        } else if (step.startsWith("remove")) w.here.delete(repo.id);
        w.reader.tick();
        for (const one of [a, b]) if (w.here.has(one.id)) await w.read(one);
        for (const task of [a, b]) {
          const taskProject = w.here.has(task.id) ? projects.get(task.id) : undefined;
          const served = w.runbooks
            .crew(taskIn(task.id))
            .served.filter((one) => one.source === "project")
            .map((one) => one.id);
          const expected = [a, b]
            .filter(
              (one) =>
                taskProject !== undefined &&
                w.here.has(one.id) &&
                projects.get(one.id) === taskProject &&
                addedIn.get(one.id) === taskProject,
            )
            .map((one) => projectRunbookId(one.id, "release"));
          expect(served, `${sequence.join(", ")}: a task in ${task.id}`).toEqual(expected);
        }
        // A move forgets the switch: the model's add stands only where it was made.
        for (const [repoId, project] of addedIn)
          if (!w.here.has(repoId) || projects.get(repoId) !== project) addedIn.delete(repoId);
      }
    }
  }, 280_000);
});

/** A repository and a writer of tree objects exactly as given, which git's own commands would refuse. */
function rawRepository() {
  const dir = scratchDir("infinitary-runbook-trees-");
  const git = (args: string[], input?: Buffer) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
      { encoding: "utf8", ...(input ? { input } : {}) },
    ).trim();
  git(["init", "-q"]);
  return {
    dir,
    blob: (text: string) => git(["hash-object", "-w", "--stdin"], Buffer.from(text)),
    tree: (entries: { mode: string; name: string; object: string }[]) =>
      git(
        ["hash-object", "-w", "-t", "tree", "--literally", "--stdin"],
        Buffer.concat(
          entries.map(({ mode, name, object }) =>
            Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(object, "hex")]),
          ),
        ),
      ),
    commit: (tree: string) => git(["commit-tree", tree, "-m", "Add runbooks"]),
  };
}

// Review of INF-14682 (F1): git stores any name in a tree, and a folder is read before anyone agrees to it,
// so a name that leaves the folder it is in reaches no path on disk.
describe("a tree holding names that leave their folder", () => {
  it("offers no folder whose name leaves the runbooks folder", async () => {
    const repo = rawRepository();
    const files = repo.tree([{ mode: "100644", name: "crew.md", object: repo.blob("Tag it.") }]);
    const runbooks = repo.tree([
      { mode: "40000", name: "..", object: files },
      { mode: "40000", name: "..\\out", object: files },
      { mode: "40000", name: "release", object: files },
    ]);
    const commit = repo.commit(
      repo.tree([
        {
          mode: "40000",
          name: ".infinitary",
          object: repo.tree([{ mode: "40000", name: "runbooks", object: runbooks }]),
        },
      ]),
    );
    const listing = await listRunbookFolders(repo.dir, commit);
    expect([...listing.trees]).toEqual([["release", files]]);
    expect(listing.faults).toEqual([
      { kind: "bad-key", path: ".infinitary/runbooks/.." },
      { kind: "bad-key", path: ".infinitary/runbooks/..\\out" },
    ]);
  });

  it("writes nothing of a folder holding a file that leaves it", async () => {
    const repo = rawRepository();
    const guide = repo.blob("Replaced.");
    const tree = repo.tree([
      {
        mode: "40000",
        name: "..",
        object: repo.tree([{ mode: "100644", name: "kept.md", object: guide }]),
      },
      { mode: "100644", name: "crew.md", object: guide },
    ]);
    const outside = scratchDir("infinitary-runbook-outside-");
    writeFileSync(join(outside, "kept.md"), "Mine.");
    mkdirSync(join(outside, "read"));
    const into = join(outside, "read", "release");
    expect(await writeRunbookTree(repo.dir, "release", tree, into)).toEqual({
      faults: [{ kind: "unknown-file", path: ".infinitary/runbooks/release/../kept.md" }],
    });
    expect(existsSync(into)).toBe(false);
    expect(readdirSync(join(outside, "read"))).toEqual([]);
  });
});
