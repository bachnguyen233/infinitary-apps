/**
 * INF-8232's plan, part 3 ("Give a GitHub write one tool rule and one
 * approval card"): a crewmate's github_write that the app keeps goes to the
 * write action of the connection serving its sign-in, so it asks on the
 * app's approval card under the integrations' typed yeses, and the next
 * write a yes covers goes with no card through either tool. A yes from the
 * action gate passes no write; a write that asks needs the crewmate's
 * reason; and a task on a computer that cannot give one keeps today's ask.
 * Each case drives the crewmate's github_write tool and the integrations
 * call over the GitHub stand-in, and reads what reached it and the record.
 */
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup } from "../../../../../tests/helpers/githubGatewayHarness";
import { oneCard } from "../../../../../tests/helpers/oneCardGateway";
import { KnowledgeService } from "../../../knowledge/knowledgeService";
import { STANDING_YES_ACTION_ID } from "../../../orchestrator/cardYeses";
import { integrationApprovalCard } from "../../../orchestrator/integrationApprovalCard";
import { STANDING_NOT_OFFERED } from "../../../orchestrator/keptWriteYes";

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const REASON = "File the meter bug the captain found where the site tracks it.";

const ISSUE = { method: "POST", path: "/repos/acme/site/issues", body: '{"title":"meter"}' };

describe("a kept github_write goes on the app's approval card", () => {
  it("asks once for another repository, then Allow for this task lets the next one go with no card through either tool (R2)", async () => {
    const { write, integrations, presented, asksOf, seen } = await oneCard();
    const before = seen.length;

    const asked = (await write.run({ ...ISSUE, reason: REASON })).text;
    expect(asked).toContain("asks the captain");
    expect(asked).toContain("It asked because it goes outside this task's own project");
    expect(presented.map((ask) => [ask.integration, ask.action, ask.reason])).toEqual([
      ["github", "write", REASON],
    ]);
    expect(seen).toHaveLength(before);
    // The same write through the integrations call gets the same answer: another card's ask.
    const viaCall = await integrations
      .forTask("task-1")
      .call("GitHub", "write", ISSUE, undefined, REASON);
    expect(viaCall.text).toContain("asks the captain");
    expect(presented).toHaveLength(2);
    expect(seen).toHaveLength(before);

    const first = asksOf("task-1")[0];
    expect(await integrations.sendAsk("task-1", first?.id ?? "", "task")).toMatchObject({
      ok: true,
    });
    expect(seen.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /repos/acme/site/issues",
    ]);

    const again = (await write.run({ ...ISSUE, reason: REASON })).text;
    expect(again).not.toContain("asks the captain");
    const againViaCall = await integrations
      .forTask("task-1")
      .call("GitHub", "write", ISSUE, undefined, REASON);
    expect(againViaCall.refused).toBeUndefined();
    expect(presented).toHaveLength(2);
    expect(seen.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /repos/acme/site/issues",
      "POST /repos/acme/site/issues",
      "POST /repos/acme/site/issues",
    ]);
  });

  it("refuses a write the connection's Off write action stops, unsent and without saying why it asked", async () => {
    const { write, integrations, presented, seen } = await oneCard();
    const github = integrations.view().integrations.find((row) => row.kind === "github");
    integrations.configure(github?.id ?? "", { actions: { write: false } });
    const before = seen.length;
    const refused = (await write.run({ ...ISSUE, reason: REASON })).text;
    expect(refused).toContain("GitHub's action write is off.");
    expect(refused).not.toContain("It asked because");
    expect(presented).toEqual([]);
    expect(seen).toHaveLength(before);
  });

  it("refuses a write that asks with no reason, keeping and sending nothing", async () => {
    const { write, presented, asksOf, seen } = await oneCard();
    const before = seen.length;
    const answer = (await write.run(ISSUE)).text;
    expect(answer).toContain("call github_write again with reason");
    expect(presented).toEqual([]);
    expect(asksOf("task-1")).toEqual([]);
    expect(seen).toHaveLength(before);
  });

  it("keeps today's ask for a task on a computer that gives no reason", async () => {
    const { write, presented, asksOf, tasks } = await oneCard(false);
    const answer = (await write.run({ ...ISSUE, reason: REASON })).text;
    expect(answer).toContain("Not sent: it goes outside this task's own project");
    expect(presented).toEqual([]);
    expect(asksOf("task-1")).toEqual([]);
    expect(tasks.get("task-1")?.delivery?.writeAsks?.map((ask) => ask.kind)).toEqual(["github"]);
  });

  it("offers Yes, and make it standing on the card of a write words could pass, and drops it where they could not", async () => {
    const { writeAs, presented } = await oneCard();
    const covers = "Reply on meter issues once a fix of yours merged.";
    // A side-effect task's reply on its own project: words could pass it.
    const reply = {
      method: "POST",
      path: "/repos/octo/meter/issues/1/comments",
      body: '{"body":"Fixed."}',
    };
    const words = (
      await writeAs("task-side-effect").run({ ...reply, reason: REASON, standing: covers })
    ).text;
    expect(words).not.toContain(STANDING_NOT_OFFERED);
    const standing = presented.at(-1);
    expect(standing?.standing).toBe(covers);
    const card = integrationApprovalCard(standing as IntegrationAsk, {
      id: "task-side-effect",
      title: "Tell",
    });
    expect(card.actions.find((action) => action.id === STANDING_YES_ACTION_ID)?.effect).toEqual({
      kind: "request_write",
      ask: standing?.id,
      integration: "once",
      standing: covers,
    });
    // A task with no project has no project to keep a direction for.
    const none = (await writeAs("task-2").run({ ...ISSUE, reason: REASON, standing: covers })).text;
    expect(none).toContain("asks the captain");
    expect(none).toContain(STANDING_NOT_OFFERED);
    expect(presented.at(-1)?.standing).toBeUndefined();
  });
});

describe("a yes the action gate kept passes no write (R8)", () => {
  it("refuses the gate's yes named as an allowance, and sends on a word yes that covers the write, recording its source on the audit stream", async () => {
    const { writeWithoutProject, tasks, seen, presented, audits } = await oneCard();
    tasks.delivery.recordAllowance("task-2", {
      words: "Yes, run that once",
      covers: "the one call the gate stopped",
      card: "card-gate",
      at: 1,
      gate: "bash:gh issue create",
    });
    tasks.delivery.recordAllowance("task-2", {
      words: "Yes, file it",
      covers: "Filing the meter issue on acme/site",
      card: "card-words",
      at: 2,
    });
    const before = seen.length;
    const gated = (await writeWithoutProject.run({ ...ISSUE, allowance: "card-gate" })).text;
    expect(gated).toContain("passes no other write");
    expect(seen).toHaveLength(before);
    expect(presented).toEqual([]);
    const sent = (await writeWithoutProject.run({ ...ISSUE, allowance: "card-words" })).text;
    expect(sent).not.toContain("Refused");
    expect(seen.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /repos/acme/site/issues",
    ]);
    // Plan part 3: the audit stream records the write's source, the yes in words.
    expect(audits.filter((call) => call.action === "write")).toEqual([
      {
        name: "integration.call",
        kind: "github",
        connection: "GitHub",
        action: "write",
        effect: "changes",
        caller: "task",
        approval: "words",
        outcome: "ran",
        input: ISSUE,
      },
    ]);
  });
});

describe("an intake send task's reply on its own project", () => {
  /** The project direction the captain said in their own words, heard on a turn. */
  function heardDirection() {
    const meter = { id: "repo-1", name: "meter", path: "/projects/meter" };
    const knowledge = new KnowledgeService({
      projects: { get: (id) => (id === meter.id ? meter : undefined), list: () => [meter] },
    });
    knowledge.directions.change({
      op: "add",
      id: "intake-replies",
      scope: meter.id,
      text: "Outside intake send tasks may post replies that plainly follow the intake page; anything odd waits for my click.",
      reason: "The captain said so in their own words.",
      heard: { from: "turn" },
    });
    return knowledge.directions;
  }
  const reply = {
    method: "POST",
    path: "/repos/octo/meter/issues/1/comments",
    body: '{"body":"Thanks."}',
  };

  it("goes with no card when it names a heard direction, and waits on the approval card when it names none", async () => {
    const { writeAs, presented, seen } = await oneCard(true, heardDirection());
    const before = seen.length;
    const named = (
      await writeAs("task-side-effect").run({ ...reply, allowance: "d:intake-replies" })
    ).text;
    expect(named).not.toContain("asks the captain");
    expect(presented).toEqual([]);
    expect(seen.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /repos/octo/meter/issues/1/comments",
    ]);
    const unnamed = (await writeAs("task-side-effect").run({ ...reply, reason: REASON })).text;
    expect(unnamed).toContain("asks the captain");
    expect(presented.map((ask) => ask.reason)).toEqual([REASON]);
    expect(seen).toHaveLength(before + 1);
  });

  // INF-8232's plan, part 6: under Ask first no yes in words passes a change
  // or send, and under Automatic review the reviewer reads it first.
  it("asks once under Ask first, and under Automatic review asks when the reviewer blocks it, though it names the direction", async () => {
    const world = await oneCard(true, heardDirection());
    const { writeAs, presented, seen, reviews } = world;
    const before = seen.length;
    world.setMode("ask");
    const asked = (
      await writeAs("task-side-effect").run({
        ...reply,
        allowance: "d:intake-replies",
        reason: REASON,
      })
    ).text;
    expect(asked).toContain("Crew actions is Ask first");
    expect(presented.map((ask) => ask.once)).toEqual([true]);
    expect(reviews).toEqual([]);

    world.setMode("auto");
    world.setVerdict("block-data");
    const blocked = (
      await writeAs("task-side-effect").run({
        ...reply,
        allowance: "d:intake-replies",
        reason: REASON,
      })
    ).text;
    expect(blocked).toContain("Crew actions is Automatic review");
    expect(presented.map((ask) => ask.once)).toEqual([true, undefined]);
    // The reviewer read the write once, as github_write; its connection's call reused that answer.
    expect(reviews.map((review) => review.tool)).toEqual(["github_write"]);
    expect(seen).toHaveLength(before);

    world.setVerdict("allow");
    await writeAs("task-side-effect").run({
      ...reply,
      allowance: "d:intake-replies",
      reason: REASON,
    });
    expect(presented).toHaveLength(2);
    expect(seen.slice(before).map((request) => `${request.method} ${request.path}`)).toEqual([
      "POST /repos/octo/meter/issues/1/comments",
    ]);
  });
});
