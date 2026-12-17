import type { FmEvent } from "@shared/events";
import { saidLine } from "@shared/i18n/said";
import type { CrewSupervisor } from "./orchestrator/crewSupervisor";
import type { FirstmateAgent } from "./orchestrator/firstmateAgent";
import { TeamQueueLeft } from "./orchestrator/teamQueueLeft";
import type { TaskService } from "./tasks/taskService";
import { ProjectChanges } from "./workspace/projectChanges";
import { ProjectContributions } from "./workspace/projectContributions";
import { ProjectSetups } from "./workspace/projectSetups";
import type { RepoRegistry } from "./workspace/repoRegistry";
import { moveImpact } from "./workspace/repositoryMove";

/** Home wiring for project cards and fork routing; each existing owner retains its writes. */
export function startHomeProjects({
  repos,
  tasks,
  devices,
  forgeFor,
  supervisor,
  broadcastEvent,
  notify,
  automationsAbout,
  fileRulesOf,
  runbooksOf,
  runbooksIn,
}: {
  repos: RepoRegistry;
  tasks: TaskService;
  devices: ConstructorParameters<typeof ProjectSetups>[0]["devices"];
  forgeFor: ConstructorParameters<typeof ProjectContributions>[0]["forgeFor"] &
    ConstructorParameters<typeof TeamQueueLeft>[0]["forgeFor"];
  supervisor: Pick<CrewSupervisor, "cards" | "hostOps">;
  broadcastEvent: (event: FmEvent) => void;
  notify: (notice: Parameters<FirstmateAgent["notifyOp"]>[0]) => void;
  /** How many automations are about a project, for a move card (INF-5005). */
  automationsAbout: (projectId: string) => number;
  /** How many rules a repository's own files declare, which move with it. */
  fileRulesOf: (repoId: string) => number;
  /** How many runbooks a repository's own folder brings, which arrive off where it moves. */
  runbooksOf?: (repoId: string) => number;
  /** How many runbooks a folder about to be added brings, for its setup card. */
  runbooksIn?: (path: string) => Promise<number>;
}) {
  const projectContributions = new ProjectContributions({
    repos,
    tasks,
    broadcastEvent,
    forgeFor,
    hasWorkingCopy: (repoId) =>
      tasks
        .listLive()
        .some(
          (record) =>
            record.repoId === repoId &&
            (Boolean(record.worktreeDir) || record.activity === "starting"),
        ),
    raise: (card) => supervisor.cards.hostCards.raiseHostCard(card),
    withdraw: (id, reason) => supervisor.cards.hostCards.withdrawHostCard(id, reason),
    note: (text, outcome) => {
      const line = typeof text === "string" ? { text } : saidLine(text);
      broadcastEvent({ type: "firstmate_note", ...line });
      notify({ facts: { kind: "project-change", outcome, title: line.text } });
    },
  });
  const projectSetups = new ProjectSetups({
    repos,
    devices,
    raiseCard: (card) => supervisor.cards.hostCards.raiseHostCard(card),
    tell: (facts) => notify({ facts }),
    broadcast: (event) => broadcastEvent(event),
    ...(runbooksIn ? { runbooksIn } : {}),
  });
  supervisor.hostOps.setProjectSetup({
    add: (offer, answers) => {
      void projectSetups.add(offer, answers).catch((error: unknown) => {
        broadcastEvent({
          type: "firstmate_note",
          text: `Could not add the project: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
    },
    decline: (offer) => projectSetups.decline(offer),
  });
  const projectChanges = new ProjectChanges({
    repos,
    devices,
    joining: (move) =>
      moveImpact(move, {
        tasksJoining: (joining) => tasks.tasksJoining(joining),
        automationsAbout,
        fileRulesOf,
        ...(runbooksOf ? { runbooksOf } : {}),
      }),
    raiseCard: (card) => supervisor.cards.hostCards.raiseHostCard(card),
    tell: (facts) => notify({ facts }),
  });
  // A project that still carries the team queue's files is looked at once,
  // at start or after a merge in it, and offered their removal (docs/forge.md,
  // "A project that still carries the team queue's files").
  const teamQueueLeft = new TeamQueueLeft({
    repos,
    forgeFor,
    tell: (facts) => notify({ facts }),
    withdrawCard: (id, reason) => supervisor.cards.hostCards.withdrawHostCard(id, reason),
  });
  supervisor.hostOps.setProjectChange({
    apply: (arg) => {
      if (ProjectContributions.ownsOffer(arg)) void projectContributions.answer(arg);
      else void projectChanges.apply(arg);
    },
    decline: (arg) => {
      if (ProjectContributions.ownsOffer(arg)) projectContributions.decline(arg);
      else projectChanges.decline(arg);
    },
    inspect: (repoId) => projectChanges.inspect(repoId),
  });
  tasks.onChange((change) => {
    for (const event of change.events) {
      if (event.kind !== "merged" && event.kind !== "landed") continue;
      const repoId = tasks.get(event.taskId)?.repoId;
      if (repoId) void teamQueueLeft.look(repoId);
    }
  });
  return { projectContributions, projectSetups, projectChanges, teamQueueLeft };
}
