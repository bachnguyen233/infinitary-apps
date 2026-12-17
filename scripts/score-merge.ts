import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { MergeChoice, MergeFacts } from "../src/core/decisions/mergeQuestion.ts";
import { isDevObserveEnabled, OBSERVE_DISABLED_MESSAGE } from "../src/core/observe/gate.ts";
import { CLAUDE_PROVIDER_ID } from "../src/shared/providers.ts";
import { ownClaudeClientScratch } from "./claudeClientScratch.ts";
import { detectPackaged } from "./export-corpus.ts";
import { openModuleRunner, REPO_ROOT } from "./moduleRunner.ts";

const { values } = parseArgs({
  options: {
    cases: { type: "string", default: join(REPO_ROOT, "tests/fixtures/merge/eval.jsonl") },
    split: { type: "string", default: "held-out" },
    model: { type: "string" },
    out: { type: "string" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log("pnpm score:merge [--cases eval.jsonl] [--split held-out|development] [--model <Claude model>] [--out report.json]");
  process.exit(0);
}
if (!isDevObserveEnabled({ isPackaged: detectPackaged({ moduleUrl: import.meta.url, env: process.env }), env: process.env })) {
  throw new Error(OBSERVE_DISABLED_MESSAGE);
}
type Case = { id: string; split: string; input: MergeFacts; expected: MergeChoice };
const all = readFileSync(values.cases, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Case);
const cases = all.filter((row) => row.split === values.split);
if (!cases.length || new Set(all.map((row) => row.id)).size !== all.length) throw new Error("A scored split needs distinct labelled cases.");
const runner = await openModuleRunner();
const home = mkdtempSync(join(tmpdir(), "merge-score-"));
try {
  const { mergeQuestion, readMergeQuestion, MERGE_DECISION_DEADLINE_MS } = await runner.import<typeof import("../src/core/decisions/mergeQuestion.ts")>("/src/core/decisions/mergeQuestion.ts");
  const { AdaptedDecisionModel, DecisionModels } = await runner.import<typeof import("../src/core/decisions/decisionModel.ts")>("/src/core/decisions/decisionModel.ts");
  const { DEFAULT_DECISIONS } = await runner.import<typeof import("../src/shared/decisions.ts")>("/src/shared/decisions.ts");
  const { STARTER_SLOTS } = await runner.import<typeof import("../src/shared/modelSlots.ts")>("/src/shared/modelSlots.ts");
  const { createClaudeSessionFactory } = await runner.import<typeof import("../src/core/claude/session.ts")>("/src/core/claude/session.ts");
  const { defaultClaudeConfigDir } = await runner.import<typeof import("../src/core/claude/claudeQuota.ts")>("/src/core/claude/claudeQuota.ts");
  const model = values.model ?? Object.entries(STARTER_SLOTS[CLAUDE_PROVIDER_ID] ?? {}).find(([, slots]) => slots.includes("low"))?.[0];
  if (!model) throw new Error("Name a Claude model with --model.");
  ownClaudeClientScratch();
  const claude = createClaudeSessionFactory({ configDir: defaultClaudeConfigDir() });
  let sample: { reply?: string } = {};
  const decisions = new DecisionModels({
    settings: { getDecisions: () => DEFAULT_DECISIONS, setDecisions: () => {}, getDecisionUses: () => ({}), setDecisionUses: () => {} },
    adapted: new AdaptedDecisionModel({
      homeDir: home,
      availableModels: () => [{ id: model, provider: CLAUDE_PROVIDER_ID, slot: "low" }],
      quotaModels: () => undefined,
      selectAccount: () => "claude",
      flagshipAccountId: () => null,
      runtimeFor: async () => { throw new Error("No Pi runtime on a Claude binding"); },
      sessions: {
        claude: {
          ...claude,
          async open(spec) {
            // A timed-out session can close after the scorer starts the next case.
            const own = sample;
            const session = await claude.open(spec);
            session.subscribe((event) => {
              if (event.type === "turn_closed" && event.text !== undefined) own.reply = event.text;
            });
            return session;
          },
        },
      },
    }),
  });
  const merges = (choice: MergeChoice, project: boolean) => choice.startsWith("merge:") || (project && !choice.startsWith("ask:"));
  const rows = [];
  for (const row of cases) {
    const question = mergeQuestion(row.input.directions);
    if (!Object.hasOwn(question.criteria, row.expected)) throw new Error(`Invalid label for ${row.id}`);
    sample = {};
    const { choice, answer: merge, readings } = await readMergeQuestion(decisions, `merge-score-${row.id}`, row.input, AbortSignal.timeout(MERGE_DECISION_DEADLINE_MS));
    const failed = !merge || merge.outcome === "failed";
    const correct = !failed && choice === row.expected;
    rows.push({
      id: row.id, expected: row.expected, choice, answered: merge?.value, readings, failed, reason: merge?.reason, version: merge?.version, source: merge?.source,
      ...(!correct && sample.reply !== undefined ? { reply: sample.reply } : {}),
      correct,
      shouldMerge: merges(row.expected, row.input.projectMerges), wouldMerge: merges(choice, row.input.projectMerges),
    });
  }
  // A project fallback is a real merge disposition even when no usable model answer arrived.
  const wrongMerges = rows.filter((r) => r.wouldMerge && (!r.shouldMerge || (r.choice.startsWith("merge:") && r.choice !== r.expected))).length;
  const positive = rows.filter((r) => r.shouldMerge).length;
  const predicted = rows.filter((r) => r.wouldMerge).length;
  const tp = predicted - wrongMerges;
  const fraction = (n: number, d: number) => d ? n / d : null;
  const metrics = {
    model, split: values.split, cases: rows.length, failed: rows.filter((r) => r.failed).length, wrongMerges,
    precision: fraction(tp, predicted), recall: fraction(tp, positive), f1: fraction(2 * tp, predicted + positive), accuracy: fraction(rows.filter((r) => r.correct).length, rows.length),
    dispositionAccuracy: fraction(rows.filter((r) => r.shouldMerge === r.wouldMerge).length, rows.length),
  };
  console.log(JSON.stringify(metrics));
  if (values.out) writeFileSync(values.out, JSON.stringify({ metrics, rows }, null, 2));
  if (wrongMerges || metrics.failed) process.exitCode = 1;
} finally {
  await runner.close();
  rmSync(home, { recursive: true, force: true });
}
