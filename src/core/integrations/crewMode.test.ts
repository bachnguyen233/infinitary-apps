import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ReviewVerdict } from "@shared/actionGate";
import type { ApprovalMode } from "@shared/approvalMode";
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { integrationApprovalCard } from "../orchestrator/integrationApprovalCard";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import {
  type IntegrationActionSpec,
  type IntegrationBinding,
  IntegrationSettingsStore,
  IntegrationsService,
} from ".";

/**
 * The crew's mode on an integration call (INF-8232's plan, part 6; the
 * captain's pick: "the mode works inside the one check; one card per
 * write"). Reads run in every mode; under Ask first a change asks on a card
 * that offers Only this time alone, whatever yes is kept; under Automatic
 * review the action gate's reviewer reads the change first. The stand-in
 * is an API that records every request it gets.
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function standIn() {
  const seen: { method: string; url: string }[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push({ method: request.method ?? "", url: request.url ?? "" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { seen, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const ACTIONS: IntegrationActionSpec[] = [
  {
    name: "search",
    label: "Search issues",
    effect: "reads",
    description: "Search issues.",
    input: z.strictObject({ query: z.string() }),
  },
  {
    name: "create",
    label: "Create an issue",
    effect: "changes",
    description: "Create an issue.",
    input: z.strictObject({ title: z.string() }),
  },
];

function linear(base: string): IntegrationBinding {
  const send = async (path: string, method: string, body?: string) => {
    const response = await fetch(`${base}${path}`, {
      method,
      ...(body !== undefined ? { body } : {}),
    });
    return { text: await response.text() };
  };
  return {
    kind: "github",
    connections: () => [{ id: "linear", account: "sam", health: "ok", actions: ACTIONS }],
    check: async () => {},
    remove: () => {},
    call: (_id, action, input) =>
      action === "search"
        ? send(`/search?q=${encodeURIComponent((input as { query: string }).query)}`, "GET")
        : send("/issues", "POST", JSON.stringify(input)),
  };
}

const REASON = "File the crash the reporter described.";

async function fixture(mode: ApprovalMode, verdict: ReviewVerdict = "allow") {
  const api = await standIn();
  const db = openInMemoryDatabase();
  cleanup.push(() => {
    db.close();
  });
  const tasks = new TaskService({ db, strict: true });
  seedTask(tasks, { id: "task-1", title: "File the bug", status: "idle" });
  const reviews: { taskId: string; tool: string; input: string }[] = [];
  const integrations = new IntegrationsService({
    bindings: [linear(api.base)],
    store: new IntegrationSettingsStore(join(scratchDir("fm-integration-mode-"), "integrations")),
    asks: {
      keep: (taskId, ask) => tasks.delivery.keepWriteAsk(taskId, ask),
      take: (taskId, askId) => tasks.delivery.takeWriteAsk(taskId, askId),
      record: (taskId, askId, outcome) =>
        tasks.delivery.recordWriteAskOutcome(taskId, askId, outcome),
      allow: (taskId, allowance) => tasks.delivery.allowIntegration(taskId, allowance),
      allowances: (taskId) => tasks.get(taskId)?.delivery?.integrationAllowances ?? [],
    },
    crew: {
      mode: () => mode,
      review: async (taskId, call) => {
        reviews.push({ taskId, ...call });
        return verdict;
      },
    },
  });
  // The kinds are a closed list; the stand-in borrows one and takes its own name.
  integrations.configure("linear", { name: "Linear" });
  // The captain set the change's Settings rule to Always allow, the widest typed yes.
  const row = integrations.view().integrations[0];
  integrations.setRule(row?.id ?? "", "create", true, row?.runsRevision);
  integrations.setRule(row?.id ?? "", "search", true, row?.runsRevision);
  const task = integrations.forTask("task-1");
  const create = (title = "Crash on open") =>
    task.call("linear", "create", { title }, undefined, REASON);
  const search = () => task.call("linear", "search", { query: "crash" }, undefined, REASON);
  const asks = () =>
    (tasks.get("task-1")?.delivery?.writeAsks ?? []).filter(
      (ask): ask is IntegrationAsk => ask.kind === "integration",
    );
  const ahead = () => {
    if (!task.ahead) throw new Error("this reach cannot ask ahead");
    return task.ahead([
      { name: "linear", action: "create", input: { title: "Crash" }, reason: REASON },
    ]);
  };
  return { api, integrations, reviews, create, search, asks, ahead };
}

describe("the crew's mode on an integration call", () => {
  it("under Ask first runs a read, and asks once for a change its Always allow rule covers", async () => {
    const { api, integrations, reviews, create, search, asks } = await fixture("ask");

    expect((await search()).refused).toBeUndefined();
    expect(api.seen).toEqual([{ method: "GET", url: "/search?q=crash" }]);

    const kept = await create();
    expect(kept.refused).toBe("refused");
    expect(kept.text).toContain("Crew actions is Ask first");
    expect(api.seen).toHaveLength(1);
    const ask = asks()[0];
    expect(ask?.once).toBe(true);

    // The card offers Not now and Only this time alone.
    const card = integrationApprovalCard(ask as IntegrationAsk, {
      id: "task-1",
      title: "File the bug",
    });
    expect(card.actions.map((action) => action.id)).toEqual(["deny", "once"]);
    expect(card.body).toContain("data-inf-ask-first");

    // A lasting choice sent another way runs nothing; Only this time runs it once.
    const lasting = await integrations.sendAsk("task-1", ask?.id ?? "", "task");
    expect(lasting.outcome).toMatchObject({ kind: "refused" });
    expect(api.seen).toHaveLength(1);
    await create("Crash on save");
    // The newest ask comes first.
    const again = asks()[0];
    expect(again?.once).toBe(true);
    expect((await integrations.sendAsk("task-1", again?.id ?? "", "once")).outcome).toEqual({
      kind: "ran",
    });
    expect(api.seen).toEqual([
      { method: "GET", url: "/search?q=crash" },
      { method: "POST", url: "/issues" },
    ]);
    expect(reviews).toEqual([]);
  });

  it("under Automatic review asks the reviewer about a change, not a read, and asks the captain on its block", async () => {
    const { api, reviews, create, search, asks } = await fixture("auto", "block-data");

    await search();
    expect(reviews).toEqual([]);
    expect(api.seen).toHaveLength(1);

    const kept = await create();
    expect(kept.refused).toBe("refused");
    expect(reviews).toEqual([
      {
        taskId: "task-1",
        tool: "infinitary-integrations-axi call",
        input: JSON.stringify({
          name: "Linear",
          action: "create",
          input: { title: "Crash on open" },
          reason: REASON,
        }),
      },
    ]);
    expect(api.seen).toHaveLength(1);
    // The block asks on the ordinary card, which keeps every choice.
    expect(asks()[0]?.once).toBeUndefined();
  });

  it("under Automatic review runs a change the reviewer allows on its kept yes", async () => {
    const { api, reviews, create } = await fixture("auto", "allow");
    expect((await create()).refused).toBeUndefined();
    expect(reviews).toHaveLength(1);
    expect(api.seen).toEqual([{ method: "POST", url: "/issues" }]);
  });

  // The review of INF-14373 (finding ask-ahead-auto-review): asking ahead
  // under Automatic review answers a row its yes covers allowed, as under
  // Full access and docs/integrations.md "Asking ahead"; the later call
  // still meets the reviewer.
  it("under Automatic review answers a change asked ahead allowed when its Always allow rule covers it", async () => {
    const { api, reviews, create, asks, ahead } = await fixture("auto", "block-data");
    const answer = await ahead();
    expect(answer.refused).toBeUndefined();
    expect(answer.data?.rows).toMatchObject([{ state: "allowed" }]);
    expect(reviews).toEqual([]);
    expect(asks()).toEqual([]);
    expect(api.seen).toEqual([]);

    expect((await create()).refused).toBe("refused");
    expect(reviews).toHaveLength(1);
    expect(api.seen).toEqual([]);
  });

  it("under Automatic review keeps and sends nothing on the reviewer's hard deny", async () => {
    const { api, create, asks } = await fixture("auto", "hard-deny");
    const answer = await create();
    expect(answer.refused).toBe("refused");
    expect(answer.text).toContain("No yes lets it run");
    expect(asks()).toEqual([]);
    expect(api.seen).toEqual([]);
  });
});
