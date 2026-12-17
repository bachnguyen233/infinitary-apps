import { savedScope } from "@shared/placeFacts";
import type { IntegrationAsk } from "@shared/writeAsk";
import { forgeScope } from "../../../src/core/integrations/scopes";
import { integrationApprovalCard } from "../../../src/core/orchestrator/integrationApprovalCard";
import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import { seedTask } from "../../../src/core/tasks/seedTask";
import { TaskService } from "../../../src/core/tasks/taskService";
import type { HomeRead } from "../browserFreshHome";

const TASK_ID = "task-cold-start-reply";
const STANDING_CARD = "integration-ask-cold-start-reply-standing";
const PLAIN_CARD = "integration-ask-cold-start-reply";

/** Each card's thread, which the window reads when the card shows. */
export const asked: HomeRead[] = [
  ["inf:cards:thread", [STANDING_CARD]],
  ["inf:cards:thread", [PLAIN_CARD]],
];

/** What the approval-card-five-actions test's story reads back. */
type Input = { task: string; reason: string; reply: string; standing: string };

/**
 * A side-effect task's held reply on its own project's issue, as a kept
 * github_write hands it to the GitHub connection (docs/forge.md, "One tool
 * rule and one approval card"): the host's approval card for it, built by
 * the host's own builder, once with the words the crewmate offered to make
 * standing (five actions) and once without (four).
 */
export default function seed(userDataDir: string, input: Input): void {
  const db = openDatabase(userDataDir);
  try {
    const tasks = new TaskService({ db, strict: true });
    seedTask(tasks, { id: TASK_ID, title: input.task, status: "idle" });
    const write = {
      method: "POST",
      path: "/repos/octo/meterlab/issues/14/comments",
      body: JSON.stringify({ body: input.reply }),
    };
    const ask: IntegrationAsk = {
      id: "cold-start-reply",
      kind: "integration",
      integration: "github",
      connection: "c-github",
      place: "GitHub",
      action: "write",
      label: "Change something on GitHub",
      description:
        "POST, PATCH, PUT or DELETE one path through the captain's GitHub sign-in; body is JSON text.",
      effect: "changes",
      reason: input.reason,
      input: JSON.stringify(write),
      scope: savedScope(forgeScope("github")(write)),
      always: "place",
      at: Date.now(),
    };
    const task = { id: TASK_ID, title: input.task };
    const cards = new CardStore(db);
    cards.upsert(
      integrationApprovalCard({ ...ask, standing: input.standing }, task, { id: STANDING_CARD }),
    );
    cards.upsert(integrationApprovalCard(ask, task, { id: PLAIN_CARD }));
  } finally {
    db.close();
  }
}
