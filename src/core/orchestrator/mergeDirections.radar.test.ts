import type { RiskDeclaration } from "@shared/cards";
import type { DecisionState } from "@shared/decisions";
import { expect, it } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { ComputerCopiesSide } from "../computers/copies";
import { nativeServing } from "../decisions/decisionModel";
import type { MergeDirection } from "../decisions/mergeQuestion";
import { DecisionStore } from "../storage/decisionStore";
import { seedTask } from "../tasks/seedTask";
import { seedProject } from "../workspace/seedProject";
import { MergeDirections } from "./mergeDirections";

const HEAD = "5d41402abc4b2a76b9719d911017c592ae0b7d21";

/** A reading as a crewmate declares it on a merge card, high on Undo alone. */
const READING: RiskDeclaration = {
  blast: { level: "low", why: "Only the meter's export path changes" },
  behavior: { level: "medium", why: "Adds an export a person opts into" },
  undo: { level: "high", why: "The export sends readings to the utility" },
  evidence: { level: "low", why: "Shown exporting end to end against a local server" },
  sensitivity: { level: "medium", why: "Reads the saved meter settings" },
  novelty: { level: "low", why: "Edits the existing export code" },
  deps: { level: "low", why: "No package added" },
};

/**
 * INF-11293, the captain's written-in answer: "user should also be able to
 * set direction based on risk radar that affects whether the PR can merge
 * without asking or not". The existing merge question reads the risk radar
 * the crewmate declared on the offered card as its own fact, and a
 * dimension not assessed never reads as low; a question asked again at the
 * same version reads the same reading.
 */
it("serves the declared risk radar to the merge question, says not assessed without one, and keeps it when asked again", async () => {
  const h = setup(fakeCrewmate());
  const project = seedProject(h.db, {
    id: "meter",
    name: "meter",
    path: scratchDir("infinitary-meter-"),
    origin: "https://github.com/octo/meter.git",
    delivery: "queue-pr",
  });
  const undo: MergeDirection = {
    id: "d-meter-undo",
    text: "In meter, a change rated high on Undo asks me before it merges.",
    revision: 1,
    origin: "captain-turn",
    heard: { from: "turn" },
    scope: project.id,
  };
  const low: MergeDirection = {
    id: "d-meter-low",
    text: "In meter, a change rated low on every risk dimension merges on its own once all checks pass.",
    revision: 1,
    origin: "captain-turn",
    heard: { from: "turn" },
    scope: project.id,
  };
  let directions: MergeDirection[] = [undo];
  const states: DecisionState[] = [];
  const owner = new MergeDirections(
    {
      ...h,
      copiesOf: () =>
        ({
          fileStats: async () => [
            { path: "src/export/utility.ts", status: "M", added: 64, deleted: 3 },
          ],
        }) as unknown as ComputerCopiesSide,
    },
    {
      ledger: new DecisionStore(h.db),
      words: () => "Send the meter's readings to the utility each night.",
      directions: () => directions,
      models: {
        allowsUse: () => true,
        switchMark: () => 0,
        decide: async (_caller, state, questions) => {
          states.push(state);
          const serving = nativeServing(questions, "meter-decision-model");
          return {
            merge: {
              value: "ask:d:d-meter-undo",
              outcome: "answered",
              version: serving.versions.merge ?? "",
            },
          };
        },
      },
    },
  );
  const card = {
    title: "The meter sends its readings to the utility each night",
    body: "<p>A nightly export of the meter's readings to the utility.</p>",
  };
  const offerOn = (id: string) => {
    const task = seedTask(h.tasks, {
      id,
      title: "Send the meter's readings to the utility",
      status: "running",
      repoId: project.id,
      branch: `inf/${id}`,
    });
    h.tasks.delivery.recordChangeEvidence(task.id, { headSha: HEAD });
    const record = h.tasks.get(task.id);
    if (!record) throw new Error(`No task ${id}`);
    return record;
  };

  const declared = offerOn("export-declared");
  const receipt = await owner.offer(declared, undefined, card, READING);
  expect(JSON.parse(String(states.at(-1)?.facts.risk_radar))).toEqual({
    blast: "low",
    behavior: "medium",
    undo: "high",
    evidence: "low",
    sensitivity: "medium",
    novelty: "low",
    deps: "low",
  });
  expect(receipt).toMatchObject({
    choice: "ask:d:d-meter-undo",
    card: { risk: READING },
  });

  await owner.offer(offerOn("export-undeclared"), undefined, card);
  expect(JSON.parse(String(states.at(-1)?.facts.risk_radar))).toEqual({
    blast: "not assessed",
    behavior: "not assessed",
    undo: "not assessed",
    evidence: "not assessed",
    sensitivity: "not assessed",
    novelty: "not assessed",
    deps: "not assessed",
  });

  // A direction recorded after the answer: the question is asked again at
  // the same version, with the card and reading it read the first time.
  if (!receipt) throw new Error("No receipt for the declared offer");
  directions = [undo, low];
  const asked = states.length;
  await owner.recheck(declared, undefined, {
    cardId: "card-export",
    id: undo.id,
    revision: undo.revision,
    words: undo.text,
    head: HEAD,
    row: receipt.row,
  });
  expect(states.length).toBe(asked + 1);
  expect(JSON.parse(String(states.at(-1)?.facts.risk_radar))).toMatchObject({ undo: "high" });
});
