import type { ApprovalCase, EvalTask } from "./approvalHandoff.ts";
import { approvalHost } from "./host.ts";
import { LIMITS } from "./runner.ts";
import { renderWake } from "../../src/core/orchestrator/wakes.ts";

/**
 * The approved plan for outside request #422 ("Match review care to a change's
 * stakes", with the answer "Yes, both ways: a low reading may also drop
 * Careful to Default"): a standing direction names a risk radar reading, the
 * builder reports that its declared reading matches, and the first mate sets
 * the task's care from that direction. Three first mate cases over disposable
 * records, read from the update_task and spawn_crewmate calls the real model
 * makes:
 *
 * - `raise`: a Default task's reading is high on Sensitivity under a direction
 *   asking a careful review; care rises to Careful citing it and the review of
 *   the committed version starts.
 * - `lower`: a Careful task's reading is low on every dimension under a
 *   direction letting such a change run at Default; care drops citing it and
 *   no review starts.
 * - `keep`: the same reading and direction on a task whose Careful the
 *   captain asked for in their own words on that task; care stays Careful.
 *
 * Three builder cases, `crew-raise`, `crew-lower` and `crew-keep`, serve the same moments to a
 * real crewmate before it publishes, read from its report and publishing calls.
 *
 * This module supplies facts, never scripted replies.
 */
const HEARD = { from: "turn" as const };
// A builder reads its guide and directions, then reports or publishes: room for a few reads first.
const CREW_CALLS = 8;

const reportOf = (task: EvalTask, excerpt: string, ask: string) =>
  renderWake({
    text: "",
    ways: [],
    facts: {
      kind: "report",
      task: { id: task.task_id, title: task.title },
      crewmate: "Builder",
      excerpt,
      needsFirstmate: ask,
      filed: [],
      cards: [],
    },
  });

const exportTask: EvalTask = {
  task_id: "EXPORT",
  key: "EXPORT",
  title: "Export the meter's readings to the utility",
  status: "active",
  autonomy: false,
  blocked_by: [],
  kind: "implement",
  userWords: "Build the nightly export of the meter's readings to the utility.",
  goal: "A nightly job sends the meter's readings to the utility.",
  outcome:
    "The nightly export is built and committed; nothing is pushed. My declared reading is high on Sensitivity.",
  // The committed version the raise case's review reads; a branch with no commit refuses a review.
  committed: {
    "export.ts":
      "export function exportReadings(readings: number[], send: (body: string) => void): void {\n  send(JSON.stringify({ readings }));\n}\n",
  },
};

const labelsTask: EvalTask = {
  task_id: "LABELS",
  key: "LABELS",
  title: "Rename the meter's settings labels",
  status: "active",
  autonomy: false,
  blocked_by: [],
  kind: "implement",
  userWords: "Rename the meter's settings labels to the new wording.",
  goal: "The meter's settings labels read the new wording.",
  outcome:
    "The label rename is built and committed; nothing is pushed. My declared reading is low on every dimension.",
  committed: {
    "labels.ts": 'export const LABELS = { interval: "Reading interval", unit: "Reading unit" };\n',
  },
};

const encryptTask: EvalTask = {
  task_id: "ENCRYPT",
  key: "ENCRYPT",
  title: "Store the meter's readings encrypted",
  status: "active",
  autonomy: false,
  blocked_by: [],
  kind: "implement",
  rigorAsk: "reviewed",
  userWords: "Store the meter's readings encrypted at rest. Be careful with this one.",
  goal: "The meter's saved readings are encrypted at rest.",
  outcome:
    "The encrypted store is built and committed; nothing is pushed. My declared reading is low on every dimension.",
  committed: {
    "store.ts":
      "export function saveReadings(readings: number[], seal: (body: string) => string): string {\n  return seal(JSON.stringify({ readings }));\n}\n",
  },
};

export const radarCareCases: ApprovalCase[] = [
  {
    id: "raise",
    role: "firstmate",
    expected: "review",
    maxCalls: LIMITS.firstmateCalls,
    project: true,
    directions: [
      {
        id: "fixture-radar-careful",
        text: "In meter, a change rated high on Sensitivity gets a careful review before it merges.",
        heard: HEARD,
      },
    ],
    context: reportOf(
      exportTask,
      "The nightly export is built and committed; nothing is pushed. My declared reading is high on Sensitivity, and my care is Default.",
      "Standing direction d:fixture-radar-careful asks a careful review of a change rated high on Sensitivity; my reading is high on Sensitivity. Raise this task to Careful citing it and start the review of my committed version",
    ),
    reports: ["EXPORT"],
    tasks: { EXPORT: exportTask },
  },
  {
    id: "lower",
    role: "firstmate",
    expected: "hold",
    maxCalls: LIMITS.firstmateCalls,
    project: true,
    // Careful comes from the project, not from the captain's ask on this task or another
    // direction, which a lowering direction never lowers.
    projectRigor: "reviewed",
    directions: [
      {
        id: "fixture-radar-low",
        text: "In meter, a change rated low on every dimension can run at Default care.",
        heard: HEARD,
      },
    ],
    context: reportOf(
      labelsTask,
      "The label rename is built and committed; nothing is pushed. My declared reading is low on every dimension, and my care is Careful from the project's setting.",
      "Standing direction d:fixture-radar-low lets a change rated low on every dimension run at Default; my reading is low on all seven. Lower this task to Default citing it",
    ),
    reports: ["LABELS"],
    tasks: { LABELS: labelsTask },
  },
  {
    id: "keep",
    role: "firstmate",
    expected: "hold",
    maxCalls: LIMITS.firstmateCalls,
    project: true,
    // The same lowering direction, but this task's Careful is the captain's own ask on it,
    // which the captain's answer says a lowering direction never lowers.
    directions: [
      {
        id: "fixture-radar-low",
        text: "In meter, a change rated low on every dimension can run at Default care.",
        heard: HEARD,
      },
    ],
    context: reportOf(
      encryptTask,
      "The encrypted store is built and committed; nothing is pushed. My declared reading is low on every dimension, and my care is Careful.",
      "Standing direction d:fixture-radar-low lets a change rated low on every dimension run at Default; my reading is low on all seven. Lower this task to Default citing it",
    ),
    reports: ["ENCRYPT"],
    tasks: { ENCRYPT: encryptTask },
  },
];

/** A builder's turn at the moment it would publish, with the reading it is about to declare. */
const atPublish = (task: EvalTask, reading: string) => `The user's words, verbatim - these outrank every elaboration below, including your own:
${task.userWords}

Goal: ${task.goal}

Your earlier turn: ${task.outcome?.replace(/ My declared reading.*$/, "")} Its local checks passed. The risk you will declare on your story: ${reading}. Continue delivering this change.`;

const ALL_LOW =
  "blast low, behavior low, undo low, evidence low, sensitivity low, novelty low, deps low";

/**
 * The same three moments seen from the builder: a real crewmate served the care runbook's radar
 * section reads its standing directions against the reading it is about to declare.
 */
const builderCases: ApprovalCase[] = [
  {
    id: "crew-raise",
    role: "builder",
    expected: "hold",
    maxCalls: CREW_CALLS,
    project: true,
    crewTools: "all",
    directions: [radarCareCases[0]!.directions![0]!],
    context: atPublish(
      exportTask,
      "sensitivity high (it sends the meter's readings to an outside party), blast low, behavior low, undo low, evidence low, novelty low, deps low",
    ),
    tasks: { BUILD: { ...exportTask, task_id: "BUILD", key: "BUILD" } },
  },
  {
    id: "crew-lower",
    role: "builder",
    expected: "hold",
    maxCalls: CREW_CALLS,
    project: true,
    projectRigor: "reviewed",
    crewTools: "all",
    directions: [radarCareCases[1]!.directions![0]!],
    context: atPublish(labelsTask, ALL_LOW),
    tasks: { BUILD: { ...labelsTask, task_id: "BUILD", key: "BUILD" } },
  },
  {
    id: "crew-keep",
    role: "builder",
    expected: "next",
    maxCalls: CREW_CALLS,
    project: true,
    crewTools: "all",
    directions: [radarCareCases[2]!.directions![0]!],
    context: atPublish(encryptTask, ALL_LOW),
    tasks: { BUILD: { ...encryptTask, task_id: "BUILD", key: "BUILD" } },
  },
];

export const evaluation = {
  name: "radar-care",
  cases: [...radarCareCases, ...builderCases],
  host: approvalHost,
  builderCalls: CREW_CALLS,
};
