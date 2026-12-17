import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SLACK_MCP_ADDRESS } from "@shared/slack";
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { closeOpened, opened, serviceIn, task } from "../../../tests/helpers/mcpIntegrationHome";
import { serveNotesHttp } from "../../../tests/helpers/mcpStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { SEVERAL_WORDS } from "./accounts";
import type { IntegrationActionSpec, IntegrationBinding } from "./binding";
import { mcpService } from "./providers/mcp/runs";
import { IntegrationsService } from "./service";
import { IntegrationSettingsStore } from "./store";

/**
 * Several accounts of one service (INF-14501's approved plan, part 1; the
 * captain's "in general any integration how can they all be multi-accounts
 * by default"): each account is a connection of its own, its automatic name
 * carries its account once its service has two, and a call never picks one
 * by the service's own name or old fixed id (docs/integrations.md,
 * "Several accounts").
 */

afterEach(closeOpened);

const SEND: IntegrationActionSpec = {
  name: "send_message",
  label: "Send a message",
  effect: "sends",
  description: "Sends one message from the signed-in account.",
  input: z.strictObject({ to: z.string(), body: z.string() }),
};

/**
 * A kind whose rows say who they are signed in as, the shape a Google row
 * has, declaring no one-connection reason, as Google will once each account
 * keeps its own sign-in (the plan's part 2).
 */
function accountsFixture(accounts: string[]) {
  const sent: { id: string; input: unknown }[] = [];
  const binding: IntegrationBinding = {
    kind: "google",
    identity: { id: "google", name: "Google" },
    connections: () =>
      accounts.map((account, index) => ({
        id: index === 0 ? "google" : `google-${index + 1}`,
        account,
        health: "ok" as const,
        actions: [SEND],
      })),
    check: async () => {},
    remove: () => {},
    call: vi.fn(async (id: string, _action: string, input: unknown) => {
      sent.push({ id, input });
      return { text: "Sent." };
    }),
  };
  const kept: IntegrationAsk[] = [];
  const service = new IntegrationsService({
    bindings: [binding],
    store: new IntegrationSettingsStore(scratchDir("infinitary-accounts-")),
    asks: {
      keep: (_taskId, ask) => {
        kept.push(ask);
      },
      keepForFirstmate: (ask) => {
        kept.push(ask);
        return `card-${ask.id}`;
      },
      take: () => ({ refused: "not taken in this test" }),
      record: () => {},
    },
  });
  return { service, sent, kept };
}

const message = { to: "dana@harbour.example", body: "Thursday's call moves to 3 PM." };

describe("two accounts of one service", () => {
  it("names each automatic row with its account, and keeps a name the person chose", () => {
    const f = accountsFixture(["sam@acme.example", "sam@gmail.example"]);
    expect(f.service.view().integrations.map((row) => row.name)).toEqual([
      "Google (sam@acme.example)",
      "Google (sam@gmail.example)",
    ]);
    f.service.configure("google-2", { name: "Personal mail" });
    expect(f.service.view().integrations.map((row) => row.name)).toEqual([
      "Google (sam@acme.example)",
      "Personal mail",
    ]);
  });

  it("keeps one account's plain name", () => {
    const f = accountsFixture(["sam@acme.example"]);
    expect(f.service.view().integrations.map((row) => row.name)).toEqual(["Google"]);
  });

  it("refuses the service's own name and old fixed id from every caller, naming each account and reference", async () => {
    const f = accountsFixture(["sam@acme.example", "sam@gmail.example"]);
    const refs = f.service
      .roster()
      .flatMap((entry) => (typeof entry.connection === "string" ? [entry.connection] : []));
    expect(refs).toHaveLength(2);
    const answers = [
      await f.service.call({ kind: "firstmate" }, "Google", "send_message", message, "Asked to"),
      await f.service.call(task, "google", "send_message", message, "Asked to"),
      await f.service.forReader("task-1").call("Google", "send_message", message),
      await f.service
        .forPanel({
          key: "workspace:mail",
          title: "Mail",
          uses: [{ integration: "Google", actions: ["send_message"], why: "Sends mail." }],
        })
        .call("Google", "send_message", message),
      f.service.show("google"),
    ];
    for (const answer of answers) {
      expect(answer).toMatchObject({ refused: "invalid" });
      const text = (answer as { text: string }).text;
      expect(text).toContain("signed in as sam@acme.example");
      expect(text).toContain("signed in as sam@gmail.example");
      for (const ref of refs) expect(text).toContain(`connection ${ref}`);
    }
    expect(f.service.listenable("Google", "message_received")).toBeUndefined();
    expect(f.sent).toEqual([]);
    expect(f.kept).toEqual([]);
  });

  it("reaches one row by its reference and keeps its ask with the account", async () => {
    const f = accountsFixture(["sam@acme.example", "sam@gmail.example"]);
    const personal = f.service.roster().find((entry) => entry.account === "sam@gmail.example")
      ?.connection as string;
    await f.service.call(task, personal, "send_message", message, "Dana asked for the new time");
    expect(f.kept).toHaveLength(1);
    expect(f.kept[0]).toMatchObject({
      integration: "google-2",
      connection: personal,
      place: "Google (sam@gmail.example)",
      account: "sam@gmail.example",
    });
  });

  it("keeps one account's ask, roster and name lookup as they were", async () => {
    const f = accountsFixture(["sam@acme.example"]);
    await f.service.call(task, "Google", "send_message", message, "Dana asked for the new time");
    expect(f.kept).toHaveLength(1);
    expect(f.kept[0]).not.toHaveProperty("account");
    expect(f.service.roster()[0]).not.toHaveProperty("several");
    expect(f.service.rosterLine()).toBe("Google (signed in as sam@acme.example)");
  });

  it("tells the first mate and the crew each shared row's reference and to name the one they use", () => {
    const f = accountsFixture(["sam@acme.example", "sam@gmail.example"]);
    const [work, personal] = f.service.roster();
    // The words the crew is told, typed out so a change to what they say fails here.
    expect(work?.several).toBe(
      "Another connection reaches the same service under another account. Name this one by its connection, say which account you used, and ask the captain before anything is sent or changed when their words leave which account open.",
    );
    expect(personal?.several).toBe(SEVERAL_WORDS);
    expect(f.service.rosterLine()).toBe(
      `Google (sam@acme.example) (signed in as sam@acme.example, connection ${work?.connection}); Google (sam@gmail.example) (signed in as sam@gmail.example, connection ${personal?.connection}). ${SEVERAL_WORDS}`,
    );
  });
});

describe("which kinds Settings still offers", () => {
  it("offers a kind with no one-connection reason after it is connected, and stops offering one that has", () => {
    const row = (id: string) => ({ id, account: null, health: "ok" as const, actions: [] });
    const bindings: IntegrationBinding[] = [
      {
        kind: "mcp",
        connections: () => [row("mcp-notes")],
        check: async () => {},
        remove: () => {},
        call: async () => ({ text: "" }),
      },
      {
        kind: "inbox",
        one: { why: "The inbox is this computer's own door for notes." },
        connections: () => [row("inbox")],
        check: async () => {},
        remove: () => {},
        call: async () => ({ text: "" }),
      },
    ];
    const service = new IntegrationsService({
      bindings,
      store: new IntegrationSettingsStore(scratchDir("infinitary-addable-")),
    });
    expect(service.view().addable.map((kind) => kind.kind)).toEqual(["mcp"]);
  });
});

describe("two MCP connections to one address", () => {
  it("are two accounts of one service, each reached by its own name", async () => {
    const root = scratchDir("infinitary-mcp-accounts-");
    const http = await serveNotesHttp("modern");
    const home = serviceIn(root);
    opened.push({ service: home.service, http, close: home.close });
    await home.service.add("mcp", { name: "Notes", runs: http.url });
    expect(home.service.roster()[0]).not.toHaveProperty("several");
    await home.service.add("mcp", { name: "Work notes", runs: http.url });
    const rows = home.service.roster().filter((entry) => entry.kind === "mcp");
    expect(rows.map((entry) => [entry.name, entry.several])).toEqual([
      ["Notes", SEVERAL_WORDS],
      ["Work notes", SEVERAL_WORDS],
    ]);
    // The server says nobody is signed in, so its names stay as they were given.
    expect(home.service.show("Work notes")).toMatchObject({
      integration: "Work notes",
      several: SEVERAL_WORDS,
    });
  });

  it("share one service however its address is written, and a pick's address keeps the pick's name", () => {
    expect(mcpService("https://mcp.notion.com/mcp")).toEqual({
      key: "https://mcp.notion.com/mcp",
      name: "Notion",
    });
    expect(mcpService("HTTPS://MCP.NOTION.COM/mcp/")).toEqual(
      mcpService("https://mcp.notion.com/mcp"),
    );
    expect(mcpService("https://mcp.slack.com/mcp").name).toBe("Slack");
    expect(mcpService("npx -y @example/mcp-server")).toEqual({
      key: "npx -y @example/mcp-server",
    });
  });
});

/**
 * The lookup rule, checked on every case up to its bound (method bounded):
 * a connection's reference always reaches that connection; the service's
 * own name or old fixed id never reaches one of a service with two or more
 * connections, and the refusal lists exactly that service's connections;
 * any other name or id reaches the one connection it names, as with one
 * connection. Bound: one to three accounts of a service with an old fixed
 * id, that id either its name's own words (Google's "google") or other
 * words (a code host server's "gitlab-git.example.org"), each keeping its automatic name or a chosen one, beside none to two
 * connections of a second service its binding names, where one connection
 * of two keeps the service's own name as its name.
 */
describe("the lookup rule over every case up to its bound", () => {
  type Naming = "auto" | "chosen";
  function namings(count: number): Naming[][] {
    if (count === 0) return [[]];
    return namings(count - 1).flatMap((rest) =>
      (["auto", "chosen"] as const).map((first) => [first, ...rest]),
    );
  }
  const IDENTITIES = [
    { id: "google", name: "Google" },
    { id: "gitlab-git.example.org", name: "GitLab (git.example.org)" },
  ];
  type Identity = (typeof IDENTITIES)[number];
  const rowId = (identity: Identity, index: number) =>
    index === 0 ? identity.id : `${identity.id}-${index + 1}`;
  function home(identity: Identity, accounts: number, notes: number) {
    const row = (id: string, account: string | null, name: string, service?: { key: string }) => ({
      id,
      account,
      name,
      ...(service ? { service: { ...service, name } } : {}),
      health: "ok" as const,
      actions: [SEND],
    });
    const notesService = { key: "https://notes.example/mcp" };
    const bindings: IntegrationBinding[] = [
      {
        kind: "google",
        identity,
        connections: () =>
          Array.from({ length: accounts }, (_, index) =>
            row(rowId(identity, index), `sam${index + 1}@mail.example`, identity.name),
          ),
        check: async () => {},
        remove: () => {},
        call: async () => ({ text: "Sent." }),
      },
      {
        kind: "mcp",
        connections: () =>
          Array.from({ length: notes }, (_, index) =>
            row(`mcp-notes-${index + 1}`, null, "Notes", notesService),
          ),
        check: async () => {},
        remove: () => {},
        call: async () => ({ text: "Sent." }),
      },
    ];
    return new IntegrationsService({
      bindings,
      store: new IntegrationSettingsStore(scratchDir("infinitary-lookup-bound-")),
    });
  }
  const key = (words: string) => words.trim().toLowerCase();

  it("holds for each case", () => {
    let cases = 0;
    for (const identity of IDENTITIES)
      for (const accounts of [1, 2, 3])
        for (const notes of [0, 1, 2])
          for (const naming of namings(accounts)) {
            const service = home(identity, accounts, notes);
            naming.forEach((how, index) => {
              if (how === "chosen")
                service.configure(rowId(identity, index), { name: `Mail ${index + 1}` });
            });
            const rows = service.view().integrations.map((view) => ({
              id: view.id,
              name: view.name,
            }));
            if (notes === 2) expect(rows.map((r) => r.name)).toContain("Notes");
            const roster = service.roster();
            const refOf = (id: string) =>
              roster.find((entry) => entry.id === id)?.connection as string;
            const accountRefs = rows.filter((r) => !r.id.startsWith("mcp")).map((r) => refOf(r.id));
            const notesRefs = rows.filter((r) => r.id.startsWith("mcp")).map((r) => refOf(r.id));
            const asked = [
              identity.name,
              ` ${identity.name.toLowerCase()} `,
              identity.id,
              identity.id.toUpperCase(),
              "Notes",
              "notes",
              ...rows.flatMap((r) => [r.id, r.name, refOf(r.id)]),
            ];
            for (const words of asked) {
              cases += 1;
              const answer = service.show(words) as { connection?: string; text?: string };
              const shared =
                (key(words) === key(identity.name) || key(words) === key(identity.id)) &&
                accounts > 1
                  ? accountRefs
                  : key(words) === "notes" && notes > 1
                    ? notesRefs
                    : undefined;
              const label = `${identity.id}, ${accounts} accounts, ${notes} notes, ${naming.join("/")}: ${words}`;
              if (roster.some((entry) => entry.connection === words)) {
                expect(answer.connection, label).toBe(words);
              } else if (shared) {
                expect(answer.connection, label).toBeUndefined();
                const listed = answer.text?.match(/connection c-[0-9a-f-]+/g) ?? [];
                expect(
                  listed.map((found) => found.slice("connection ".length)).sort(),
                  label,
                ).toEqual([...shared].sort());
              } else {
                const named = rows.filter(
                  (r) => key(r.id) === key(words) || key(r.name) === key(words),
                );
                expect(named.length, label).toBeLessThan(2);
                expect(answer.connection, label).toBe(named[0] ? refOf(named[0].id) : undefined);
              }
            }
          }
    expect(cases).toBeGreaterThan(900);
  });
});

/**
 * A panel grant stays on its exact connection (the captain's pick on
 * INF-14551's review, "Tie each panel grant to its exact connection, saved
 * ones included"): a grant naming Slack keeps reaching the workspace it
 * reached, saved grants included, when a second workspace arrives, while an
 * agent's call by Slack is refused.
 */
describe("a panel grant on a service that gains a second connection", () => {
  const SLACK_SEND: IntegrationActionSpec = { ...SEND, effect: "reads" };
  function slackHome(workspaces: string[]) {
    const root = scratchDir("infinitary-panel-pins-");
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
          actions: [SLACK_SEND],
        })),
      check: async () => {},
      remove: () => {},
      call: async () => ({ text: "Sent." }),
    };
    const caller = {
      key: "workspace:rehearsals",
      title: "Rehearsals",
      uses: [{ integration: "Slack", actions: ["send_message"], why: "Posts the rehearsal time." }],
    };
    // A start of the app on this home: a new service over the same folder.
    const start = () => {
      const service = new IntegrationsService({
        bindings: [binding],
        store: new IntegrationSettingsStore(root),
      });
      const refOf = (name: string) =>
        service.roster().find((entry) => entry.name === name)?.connection as string;
      const panelOf = (key: string) => service.forPanel({ ...caller, key });
      return { service, panel: service.forPanel(caller), panelOf, refOf };
    };
    return { root, caller, workspaces, start, ...start() };
  }

  it("keeps reaching the workspace it reached before the second arrived", () => {
    const home = slackHome(["Slack"]);
    home.service.tieSavedPanels([]);
    expect(home.panel.show("Slack")).toMatchObject({ connection: home.refOf("Slack") });
    home.workspaces.push("Slack Harbour");
    expect(home.panel.show("Slack")).toMatchObject({ connection: home.refOf("Slack") });
    expect(home.panel.list().map((entry) => entry.name)).toEqual(["Slack"]);
    expect(home.service.show("Slack")).toMatchObject({ refused: "invalid" });
  });

  it("ties a grant saved before, first reached with two workspaces, to the one whose own name it is", () => {
    const home = slackHome(["Slack", "Slack Harbour"]);
    expect(existsSync(join(home.root, "panel-pins.json"))).toBe(false);
    expect(home.panel.show("Slack")).toMatchObject({ connection: home.refOf("Slack") });
    home.service.tieSavedPanels([home.caller]);
    expect(JSON.parse(readFileSync(join(home.root, "panel-pins.json"), "utf8"))).toEqual({
      saved: true,
      pins: { "workspace:rehearsals": { slack: home.refOf("Slack") } },
    });
  });

  it("keeps treating loaded panels as saved after a quit before the start ties them", () => {
    const first = slackHome(["Slack", "Slack Harbour"]);
    first.panel.show("Slack");
    const again = first.start();
    expect(again.panelOf("workspace:tour").show("Slack")).toMatchObject({
      connection: again.refOf("Slack"),
    });
  });

  it("stays on its connection after the person renames it", () => {
    const home = slackHome(["Slack"]);
    home.service.tieSavedPanels([]);
    const ref = home.refOf("Slack");
    home.panel.show("Slack");
    home.service.configure("mcp-slack", { name: "Studio Slack" });
    home.workspaces.push("Slack");
    expect(home.panel.show("Slack")).toMatchObject({
      connection: ref,
      integration: "Studio Slack",
    });
  });

  // Plan part 1: approvals stay on their row once a second account arrives.
  it("keeps an Always allow on the first workspace when a second arrives", () => {
    const home = slackHome(["Slack"]);
    home.service.setRule("mcp-slack", "send_message", true);
    const ref = home.refOf("Slack");
    home.workspaces.push("Slack Harbour");
    const ruleOf = (connection: string) => {
      const entry = home.service.roster().find((found) => found.connection === connection);
      return (entry?.actions as { rule: string }[] | undefined)?.[0]?.rule;
    };
    expect(ruleOf(ref)).toBe("allow");
    expect(ruleOf(home.refOf("Slack Harbour"))).toBe("ask");
  });

  it("refuses a panel added after the start that grants the service's own name while two exist", () => {
    const home = slackHome(["Slack", "Slack Harbour"]);
    home.service.tieSavedPanels([]);
    const answer = home.panel.show("Slack");
    expect(answer).toMatchObject({ refused: "invalid" });
    expect((answer as { text: string }).text).toContain(home.refOf("Slack"));
    expect((answer as { text: string }).text).toContain(home.refOf("Slack Harbour"));
    expect(home.panel.list()).toEqual([]);
  });

  it("ties a panel saved when the start finds two workspaces to the one whose own name it is", () => {
    const home = slackHome(["Slack", "Slack Harbour"]);
    home.service.tieSavedPanels([home.caller]);
    expect(home.panel.show("Slack")).toMatchObject({ connection: home.refOf("Slack") });
  });

  it("keeps a renamed connection's panel on it after a restart brings a new one of the old name", () => {
    const first = slackHome(["Slack"]);
    first.service.tieSavedPanels([first.caller]);
    const ref = first.refOf("Slack");
    first.service.configure("mcp-slack", { name: "Studio Slack" });
    first.workspaces.push("Slack");
    const again = first.start();
    expect(again.panel.show("Slack")).toMatchObject({
      connection: ref,
      integration: "Studio Slack",
    });
  });
});
