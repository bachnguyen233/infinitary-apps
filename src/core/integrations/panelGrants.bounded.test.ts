import { rmSync } from "node:fs";
import { SLACK_MCP_ADDRESS } from "@shared/slack";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { IntegrationActionSpec, IntegrationBinding } from "./binding";
import { mcpService } from "./providers/mcp/runs";
import { IntegrationsService } from "./service";
import { IntegrationSettingsStore } from "./store";

/**
 * The tie rule, checked on every sequence of events up to its bound
 * (method bounded; the captain's pick on INF-14551's review, "Tie each
 * panel grant to its exact connection, saved ones included"):
 *
 * A panel entry that has reached a connection reaches that connection
 * alone while it exists, across renames, new connections of the same
 * service and restarts. An entry with no such connection reaches what any
 * caller's name lookup gives, the refusal of a service's own name while it
 * has two connections included, except an entry of a panel saved before
 * this build, which until the start's tie has run once reaches the one
 * connection whose own name it is.
 *
 * Bound: a home starting with one or two Slack workspaces, one panel saved
 * before this build and one added after its first start's tie, both
 * granting "Slack", and every sequence of five events among: either panel
 * reaching, the start's tie (once a start), renaming the connection named
 * Slack, adding a connection named Slack, removing the oldest connection
 * and a restart.
 */

const READ: IntegrationActionSpec = {
  name: "read_channel",
  label: "Read a channel",
  effect: "reads",
  description: "Reads one channel's latest messages.",
  input: z.strictObject({ channel: z.string() }),
};

type Event = "reach saved" | "reach later" | "tie" | "rename" | "add" | "remove" | "restart";
const EVENTS: Event[] = ["reach saved", "reach later", "tie", "rename", "add", "remove", "restart"];
const LENGTH = 5;
type Panel = "saved" | "later";
type Row = { id: string; name: string };

/** The rule's own bookkeeping, apart from the service's. */
class Rule {
  rows: Row[];
  ties: Partial<Record<Panel, string>> = {};
  savedTied = false;
  tiedThisStart = false;
  private made: number;
  constructor(start: string[]) {
    this.rows = start.map((name, index) => ({ id: `mcp-slack-${index + 1}`, name }));
    this.made = start.length;
  }
  named(): Row | undefined {
    return this.rows.find((row) => row.name.toLowerCase() === "slack");
  }
  applies(event: Event): boolean {
    if (event === "reach later") return this.savedTied;
    if (event === "tie") return !this.tiedThisStart;
    if (event === "rename") return this.named() !== undefined;
    if (event === "add") return this.named() === undefined;
    if (event === "remove") return this.rows.length > 0;
    return true;
  }
  add(): Row {
    this.made += 1;
    const row = { id: `mcp-slack-${this.made}`, name: "Slack" };
    this.rows.push(row);
    return row;
  }
  /** The connection the rule says a reach gets, or undefined for a refusal. */
  reach(panel: Panel): Row | undefined {
    const tied = this.rows.find((row) => row.id === this.ties[panel]);
    if (tied) return tied;
    const found =
      panel === "saved" && !this.savedTied
        ? this.named()
        : this.rows.length === 1
          ? this.named()
          : undefined;
    if (found) this.ties[panel] = found.id;
    return found;
  }
  tie(): void {
    this.tiedThisStart = true;
    if (this.savedTied) return;
    if (!this.rows.some((row) => row.id === this.ties.saved)) {
      const found = this.named();
      if (found) this.ties.saved = found.id;
    }
    this.savedTied = true;
  }
}

/** Every sequence of `length` events each of which can happen where it stands. */
function sequences(start: string[], length: number): Event[][] {
  const grow = (made: Event[]): Event[][] => {
    if (made.length === length) return [made];
    return EVENTS.filter((event) => replay(start, made).applies(event)).flatMap((event) =>
      grow([...made, event]),
    );
  };
  return grow([]);
}

/** The rule's state after these events. */
function replay(start: string[], events: Event[]): Rule {
  const rule = new Rule(start);
  for (const event of events) {
    if (event === "reach saved") rule.reach("saved");
    else if (event === "reach later") rule.reach("later");
    else if (event === "tie") rule.tie();
    else if (event === "rename") (rule.named() as Row).name = "Studio Slack";
    else if (event === "add") rule.add();
    else if (event === "remove") rule.rows.shift();
    else rule.tiedThisStart = false;
  }
  return rule;
}

function run(start: string[], events: Event[]): number {
  const rule = new Rule(start);
  const root = scratchDir("infinitary-panel-ties-");
  const rows = rule.rows.map((row) => ({ ...row }));
  const binding: IntegrationBinding = {
    kind: "mcp",
    connections: () =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        runs: SLACK_MCP_ADDRESS,
        service: mcpService(SLACK_MCP_ADDRESS),
        account: null,
        health: "ok" as const,
        actions: [READ],
      })),
    check: async () => {},
    remove: () => {},
    call: async () => ({ text: "Read." }),
  };
  const caller = (panel: Panel) => ({
    key: `workspace:${panel}`,
    title: panel,
    uses: [{ integration: "Slack", actions: ["read_channel"], why: "Shows the channel." }],
  });
  const open = () =>
    new IntegrationsService({ bindings: [binding], store: new IntegrationSettingsStore(root) });
  let service = open();
  let renamed = 0;
  let reaches = 0;
  for (const [index, event] of events.entries()) {
    const label = `${start.join("+")}: ${events.slice(0, index + 1).join(", ")}`;
    if (event === "reach saved" || event === "reach later") {
      const panel: Panel = event === "reach saved" ? "saved" : "later";
      const expected = rule.reach(panel);
      const refOf = (id: string) =>
        service.roster().find((entry) => entry.id === id)?.connection as string;
      const answer = service.forPanel(caller(panel)).show("Slack") as { connection?: string };
      expect(answer.connection, label).toBe(expected ? refOf(expected.id) : undefined);
      reaches += 1;
    } else if (event === "tie") {
      // A start hands over the panels it loaded: the later one exists only once a start tied.
      service.tieSavedPanels(
        rule.savedTied ? [caller("saved"), caller("later")] : [caller("saved")],
      );
      rule.tie();
    } else if (event === "rename") {
      const row = rule.named() as Row;
      renamed += 1;
      row.name = `Studio Slack ${renamed}`;
      service.configure(row.id, { name: row.name });
    } else if (event === "add") {
      rows.push({ ...rule.add() });
    } else if (event === "remove") {
      rule.rows.shift();
      rows.shift();
    } else {
      rule.tiedThisStart = false;
      service = open();
    }
  }
  rmSync(root, { recursive: true, force: true });
  return reaches;
}

describe("the tie rule over every sequence up to its bound", () => {
  it("holds for each sequence", () => {
    let reaches = 0;
    let runs = 0;
    for (const start of [["Slack"], ["Slack", "Slack Harbour"]])
      for (const events of sequences(start, LENGTH)) {
        reaches += run(start, events);
        runs += 1;
      }
    // The bound's sequences number 5,843, with 7,934 reaches among them.
    expect(runs).toBeGreaterThan(5_000);
    expect(reaches).toBeGreaterThan(7_000);
  }, 120_000);
});
