/**
 * What a move card counts (INF-8221's approved plan, the project-file-rules
 * part): a moved repository takes its file rules along, turned off, and the
 * move card counts them apart from the automations about a project the move
 * empties. A rule of a repository leaving an emptied project is about that
 * project already, so it is counted once, as a file rule.
 */
import { expect, it } from "vitest";
import { moveImpact, type RepositoryMove } from "./repositoryMove";

const move: RepositoryMove = {
  repos: [
    { id: "repo-harbour", name: "harbour", from: "project-docks" },
    { id: "repo-lighthouse", name: "lighthouse", from: "project-coast" },
  ],
  sources: [
    { id: "project-docks", key: "DOCK", name: "Docks", empties: false },
    { id: "project-coast", key: "COAST", name: "Coast", empties: true },
  ],
  target: { kind: "existing", id: "project-sea", key: "SEA", name: "Sea" },
};

it("counts every moving repository's file rules apart from an emptied project's other automations", () => {
  const impact = moveImpact(move, {
    tasksJoining: () => [],
    automationsAbout: (projectId) => ({ "project-docks": 7, "project-coast": 3 })[projectId] ?? 0,
    fileRulesOf: (repoId) => ({ "repo-harbour": 2, "repo-lighthouse": 1 })[repoId] ?? 0,
  });
  // Coast empties: its 3 automations, the lighthouse rule among them, which
  // is counted once, with harbour's 2, as the file rules that arrive off.
  expect(impact).toMatchObject({ automations: 2, fileRules: 3 });
});

// INF-14675's approved plan, part 1: a move takes a repository's runbooks along, arriving off, so the
// card counts every moving repository's, and says nothing where there are none.
it("counts every moving repository's runbooks, and none where no repository brings one", () => {
  const reach = { tasksJoining: () => [], automationsAbout: () => 0 };
  const counts: Record<string, number> = { "repo-harbour": 2, "repo-lighthouse": 1 };
  expect(moveImpact(move, { ...reach, runbooksOf: (id) => counts[id] ?? 0 }).runbooks).toBe(3);
  expect(moveImpact(move, { ...reach, runbooksOf: () => 0 })).not.toHaveProperty("runbooks");
});
