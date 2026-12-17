import { SLACK_MCP_ADDRESS } from "@shared/slack";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { IntegrationSettingsStore, IntegrationsService } from "../integrations";
import type { IntegrationBinding } from "../integrations/binding";
import { mcpService } from "../integrations/providers/mcp/runs";
import { SLACK_EVENTS, SLACK_MENTIONED } from "../integrations/providers/mcp/slackEvents";
import { openInMemoryDatabase } from "../storage/db";
import { ScheduleStore } from "../storage/scheduleStore";
import { Scheduler } from "./scheduler";
import { integrationEvents, withTaskEvents } from "./taskEvents";

/**
 * An Automation rule that names a service with several connections by the
 * service's own name gets the integrations' refusal, which lists each
 * connection, never "Nothing connected" (INF-14501 part 1; docs/integrations.md,
 * "Several accounts"; AGENTS.md: a refusal carries what passes).
 */
/** Slack's mention event, which needs no filter. */
const EVENTS = SLACK_EVENTS.filter((spec) => spec.name === SLACK_MENTIONED);

function schedulerWith(workspaces: string[]) {
  const binding: IntegrationBinding = {
    kind: "mcp",
    connections: () =>
      workspaces.map((name, index) => ({
        id: index === 0 ? "mcp-slack" : `mcp-slack-${index + 1}`,
        name,
        runs: SLACK_MCP_ADDRESS,
        service: mcpService(SLACK_MCP_ADDRESS),
        account: null,
        health: "ok" as const,
        actions: [],
        events: EVENTS,
      })),
    look: async () => ({ cursor: "0", items: [] }),
    check: async () => {},
    remove: () => {},
    call: async () => ({ text: "" }),
  };
  const integrations = new IntegrationsService({
    bindings: [binding],
    store: new IntegrationSettingsStore(scratchDir("infinitary-rule-accounts-")),
  });
  const scheduler = new Scheduler({
    store: new ScheduleStore(openInMemoryDatabase()),
    notify: () => null,
    broadcastEvent: () => {},
    now: () => Date.UTC(2026, 11, 16, 17, 0),
    events: withTaskEvents({ resolve: () => undefined }, integrationEvents(integrations)),
  });
  const listen = (integration: string) =>
    scheduler.create(
      { kind: "event", integration, event: SLACK_MENTIONED },
      "Summarize what arrived: {{events}}",
      true,
      "Rehearsal updates",
    );
  return { integrations, listen, workspaces };
}

describe("an Automation rule on a service with several connections", () => {
  it("is refused by the service's own name with each connection listed", () => {
    const { integrations, listen } = schedulerWith(["Slack", "Slack Harbour"]);
    const refs = integrations.roster().map((entry) => entry.connection as string);
    let thrown = "";
    try {
      listen("Slack");
    } catch (error) {
      thrown = (error as Error).message;
    }
    expect(thrown).toContain('"Slack" names a service with 2 connections');
    expect(thrown).toContain(`Slack (connection ${refs[0]})`);
    expect(thrown).toContain(`Slack Harbour (connection ${refs[1]})`);
    expect(thrown).not.toContain("Nothing connected");
  });

  it("listens by one connection's own name, and by the service's name while it has one", () => {
    expect(() => schedulerWith(["Slack", "Slack Harbour"]).listen("Slack Harbour")).not.toThrow();
    expect(() => schedulerWith(["Slack"]).listen("Slack")).not.toThrow();
  });

  // Plan part 1: Automation rules stay on their row once a second account arrives.
  it("keeps a rule made with one workspace on it when a second arrives", () => {
    const { integrations, listen, workspaces } = schedulerWith(["Slack"]);
    const ref = integrations.roster()[0]?.connection;
    const rule = listen("Slack");
    workspaces.push("Slack Harbour");
    expect(
      rule.spec.kind === "event" && integrations.listenable(rule.spec.integration, SLACK_MENTIONED),
    ).toMatchObject({
      connection: ref,
    });
  });
});
