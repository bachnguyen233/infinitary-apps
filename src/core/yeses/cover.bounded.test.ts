import type { IntegrationAllowance, IntegrationAsk } from "@shared/writeAsk";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { githubIntegration, IntegrationsService } from "../integrations";
import type { IntegrationAskStore } from "../integrations/askStore";
import type { IntegrationActionSpec } from "../integrations/binding";
import { placeAsks } from "../integrations/placeAsks";
import { forgeScope } from "../integrations/scopes";
import { IntegrationSettingsStore } from "../integrations/store";
import { actionSignature, IntegrationYeses, scopeOf } from "./integrationYeses";
import { type ActionWrite, type ApiWrite, cover, type OutsideCaller } from "./outsideYeses";

/**
 * Bounded check of the one consent check (part 2 of the approved plan for
 * one consent model, INF-8232): `cover` alone decides whether an outside
 * write goes without the captain's click. Each `it` names the plan's rule
 * it owns; R6 is owned by lastingYes.bounded.test.ts, and R3's merge and
 * default-branch parts and R7 by sentOnce.bounded.test.ts, beside this file.
 *
 * R1: every write that goes names exactly one source that let it go.
 * R3: no yes lets an unsafe data reader's change or send, or an Off
 *     action, go.
 * R4: a typed yes covers a write only when its sign-in, action, place, the
 *     action's description and its rule mark all match the yes; the
 *     Settings rule covers the whole action, so its place does not matter.
 * R5: a yes in words passes only the writes the captain's answer A allows:
 *     on the task's own project or through the github.com sign-in.
 * R8 (part 3): a yes from the action gate passes no write named with it.
 * And the split part 3 closes: one write to another repository that goes
 * on a place yes as an action call now asks through that same connection
 * as an API write. R2 is owned by oneCard.bounded.test.ts, which drives
 * both tools. Every crewmate here works under Full access;
 * mode.bounded.test.ts owns what the crew's mode changes (R9, step 3).
 */

const EFFECTS = ["reads", "changes", "sends"] as const;
const BOOLS = [false, true] as const;

/** Every caller of an action call: the first mate, a panel, a crewmate, a reader's crewmate. */
const ACTION_CALLERS: OutsideCaller[] = [
  { kind: "firstmate" },
  { kind: "panel" },
  { kind: "task", taskId: "t-1", reader: false, mode: "full" },
  { kind: "task", taskId: "t-1", reader: true, mode: "full" },
];

/** The yeses an action call may hold, in the order the plan gives (typed yeses, step 3). */
const TYPED_ORDER = ["always", "place-asks", "place", "task"] as const;

describe("one check for an action call", () => {
  it("R1 and R3: goes on exactly the first typed yes that holds, and a reader's change or send never goes", () => {
    let cases = 0;
    for (const caller of ACTION_CALLERS)
      for (const effect of EFFECTS)
        for (const passesOn of BOOLS)
          for (const rule of BOOLS)
            for (const placeAsks of BOOLS)
              for (const place of BOOLS)
                for (const task of BOOLS) {
                  const held = { always: rule, "place-asks": placeAsks, place, task };
                  const read: string[] = [];
                  const seen = (name: string, held: boolean) => {
                    read.push(name);
                    return held;
                  };
                  const request: ActionWrite = {
                    kind: "action",
                    effect,
                    passesOn,
                    yeses: {
                      rule: () => seen("always", rule),
                      placeAsks: () => seen("place-asks", placeAsks),
                      place: () => seen("place", place),
                      task: (taskId) => seen(`task ${taskId}`, task),
                    },
                  };
                  const answer = cover(request, caller);
                  cases++;
                  const label = JSON.stringify({ caller, effect, passesOn, held });
                  const reader = caller.kind === "task" && caller.reader;
                  if (reader) {
                    // Only a read the captain Always allowed themselves runs, on a place that does not pass it on.
                    const runs = effect === "reads" && !passesOn && rule;
                    expect(answer, label).toEqual(
                      runs ? { goes: "reader" } : { asks: true, screen: false },
                    );
                    // No yes smaller than the rule is ever read for a reader.
                    expect(
                      read.filter((one) => one !== "always"),
                      label,
                    ).toEqual([]);
                    continue;
                  }
                  // Allow for this task covers only its own task's crewmate.
                  const first = TYPED_ORDER.find(
                    (source) => held[source] && (source !== "task" || caller.kind === "task"),
                  );
                  expect(answer, label).toEqual(
                    first ? { goes: first } : { asks: true, screen: caller.kind === "task" },
                  );
                  if (first) {
                    // The one source named is a yes that held, and none after it was read.
                    const named = first === "task" ? "task t-1" : first;
                    expect(read.at(-1), label).toBe(named);
                  }
                }
    expect(cases).toBe(4 * 3 * 2 * 2 * 2 * 2 * 2);
  });
});

/** Every sign-in an API write goes through. */
const SIGN_INS: ApiWrite["signIn"][] = [
  { via: "project" },
  { via: "account" },
  { via: "connection", name: "GitHub" },
];
/** No named yes, one that still stands, one that no longer does. */
const ALLOWANCES = [undefined, "card-standing", "card-gone"] as const;
const STANDING = { card: "card-standing", words: "reply to the issue thanking them" };

describe("one check for an API write", () => {
  it("R1, R3 and R5: goes on its own project or a standing yes in words only where answer A lets words pass", () => {
    let cases = 0;
    // A run start is always on the task's own project (`startsRun`), so only an own write varies it.
    for (const signIn of SIGN_INS)
      for (const own of BOOLS)
        for (const runStart of own ? BOOLS : [false])
          for (const reader of BOOLS)
            for (const answers of BOOLS)
              for (const sideEffect of BOOLS)
                for (const allowance of ALLOWANCES) {
                  const asked: string[] = [];
                  const request: ApiWrite = {
                    kind: "api",
                    signIn,
                    own,
                    runStart: () => runStart,
                    ...(allowance ? { allowance } : {}),
                    standing: (_task, named) => {
                      asked.push(named);
                      return named === STANDING.card ? STANDING : undefined;
                    },
                  };
                  const caller: OutsideCaller = {
                    kind: "task",
                    taskId: "t-1",
                    reader,
                    mode: "full",
                    answers,
                    sideEffect,
                    project: true,
                  };
                  const answer = cover(request, caller);
                  cases++;
                  const label = JSON.stringify({
                    signIn,
                    own,
                    runStart,
                    reader,
                    mode: "full",
                    answers,
                    sideEffect,
                    allowance,
                  });

                  // Worked out from the plan's order, not from the code.
                  const project = signIn.via === "project";
                  const heldOnOwn = (answers || sideEffect) && !runStart;
                  const goesAtOnce = !reader && project && own && !heldOnOwn;
                  // Answer A: words pass on the task's own project or through the github.com sign-in, never for a reader.
                  const wordsMayPass =
                    !reader && (signIn.via === "account" || (project && own && heldOnOwn));

                  if (reader) {
                    expect("goes" in answer, label).toBe(false);
                    expect(asked, label).toEqual([]);
                  }
                  if (goesAtOnce) {
                    expect(answer, label).toEqual({ goes: "own-project" });
                    expect(asked, label).toEqual([]);
                    continue;
                  }
                  if (allowance === undefined) {
                    expect(answer, label).toMatchObject({
                      asks: true,
                      keep: { soft: wordsMayPass },
                    });
                    expect("passedNothing" in answer, label).toBe(false);
                  } else if (!wordsMayPass) {
                    expect(answer, label).toMatchObject({
                      asks: true,
                      keep: { soft: false },
                      passedNothing: allowance,
                    });
                    expect(asked, label).toEqual([]);
                  } else if (allowance === STANDING.card) {
                    expect(answer, label).toEqual({ goes: "words", yes: STANDING });
                  } else {
                    expect(answer, label).toEqual({ refused: "not-standing", allowance });
                  }
                }
    expect(cases).toBe(3 * 3 * 2 * 2 * 2 * 3);
  });

  it("R8: a yes the action gate kept, named as an allowance, passes no write for any caller or sign-in", () => {
    let cases = 0;
    for (const signIn of SIGN_INS)
      for (const own of BOOLS)
        for (const runStart of own ? BOOLS : [false])
          for (const reader of BOOLS)
            for (const answers of BOOLS)
              for (const sideEffect of BOOLS)
                for (const connection of [undefined, "c-github"]) {
                  const request: ApiWrite = {
                    kind: "api",
                    signIn,
                    own,
                    runStart: () => runStart,
                    allowance: GATE_YES.card,
                    standing: (_task, named) => (named === GATE_YES.card ? GATE_YES : undefined),
                    ...(connection ? { connection: () => connection } : {}),
                  };
                  const caller: OutsideCaller = {
                    kind: "task",
                    taskId: "t-1",
                    reader,
                    mode: "full",
                    answers,
                    sideEffect,
                    project: true,
                  };
                  const answer = cover(request, caller);
                  cases++;
                  const label = JSON.stringify({
                    signIn,
                    own,
                    runStart,
                    reader,
                    mode: "full",
                    answers,
                    sideEffect,
                    connection,
                  });
                  // The only write that goes is one its own project sends with no yes at all.
                  const project = signIn.via === "project";
                  const heldOnOwn = (answers || sideEffect) && !runStart;
                  if (!reader && project && own && !heldOnOwn) {
                    expect(answer, label).toEqual({ goes: "own-project" });
                    continue;
                  }
                  expect("goes" in answer, label).toBe(false);
                  const wordsMayPass =
                    !reader && (signIn.via === "account" || (project && own && heldOnOwn));
                  if (wordsMayPass)
                    expect(answer, label).toEqual({
                      refused: "gate-yes",
                      allowance: GATE_YES.card,
                    });
                  else
                    expect(answer, label).toMatchObject({
                      asks: true,
                      passedNothing: GATE_YES.card,
                    });
                }
    expect(cases).toBe(3 * 3 * 2 * 2 * 2 * 2);
  });
});

/** An Already allowed entry the action gate kept for the one call it stopped. */
const GATE_YES = { card: "card-gate", words: "Yes, run that once", gate: true as const };

describe("one check over the kept typed yeses", () => {
  const REF = "c-github";
  const REPO = "/repos/octo/meterlab";
  const description = "Send a write to the GitHub API";

  function spec(words: string): IntegrationActionSpec {
    return {
      name: "write",
      description: words,
      effect: "changes",
      scope: forgeScope("github"),
    } as unknown as IntegrationActionSpec;
  }

  /** Every typed yes of one call, each read from its own store. */
  function typed(
    store: IntegrationSettingsStore,
    yeses: IntegrationYeses,
    ref: string,
    at: IntegrationActionSpec,
    input: unknown,
  ): ActionWrite["yeses"] {
    // GitHub's binding declares no place that asks the captain itself.
    const row = { ref, binding: {}, connection: { actions: [at] } };
    return {
      rule: () => yeses.ruleAllows(ref, at),
      placeAsks: () => placeAsks(store, row, at),
      place: () => yeses.placeAllows(ref, at, input),
      task: (taskId) => yeses.taskAllows(taskId, ref, at, input),
    };
  }

  function call(path: string) {
    return { method: "POST", path, body: '{"body":"Thanks for the report."}' };
  }

  /**
   * The yeses kept for one place through their one writer: Always allow
   * here, and Allow for this task as the captain's click keeps it.
   */
  function kept() {
    const store = new IntegrationSettingsStore(scratchDir("infinitary-cover-yeses-"));
    // Each task keeps its own yeses, as the task's delivery facts do.
    const allowances = new Map<string, IntegrationAllowance[]>();
    const asks: IntegrationAskStore = {
      keep: () => {},
      take: () => ({ refused: "no ask is taken here" }),
      record: () => {},
      allowances: (taskId) => allowances.get(taskId) ?? [],
      allow: (taskId, allowance) => {
        allowances.set(taskId, [...(allowances.get(taskId) ?? []), allowance]);
      },
    };
    const yeses = new IntegrationYeses(store, asks, () => 1_765_000_000_000);
    const at = spec(description);
    const input = call(`${REPO}/issues/7/comments`);
    const scope = scopeOf(at, input);
    expect(yeses.keepPlace(REF, at, scope, "card-place")).toBe(true);
    const ask: IntegrationAsk = {
      id: "ia-1",
      kind: "integration",
      integration: "github",
      connection: REF,
      place: "GitHub",
      action: "write",
      input: JSON.stringify(input),
      scope: { key: scope.key, words: scope.words },
      at: 1_765_000_000_000,
    };
    expect(yeses.allowForTask("t-1", REF, at, ask)).toBeDefined();
    return { store, yeses };
  }

  it("R4: a place or task yes covers a write only when sign-in, action, place, description and rule mark all match", () => {
    let cases = 0;
    const paths: [string, boolean][] = [
      [`${REPO}/issues/7/comments`, true],
      // Another change inside the same repository is the same place.
      [`${REPO}/issues/9/comments`, true],
      ["/repos/octo/other/issues/7/comments", false],
    ];
    for (const sameRef of BOOLS)
      for (const sameAction of BOOLS)
        for (const [path, samePlace] of paths)
          for (const sameDescription of BOOLS)
            for (const sameMark of BOOLS) {
              const { store, yeses } = kept();
              if (!sameMark) store.writeRuleMarks({ [REF]: { write: "changed-once" } });
              const base = spec(
                sameDescription ? description : "Send a write to the GitHub REST API",
              );
              const at = sameAction
                ? base
                : ({ ...base, name: "write-file" } as IntegrationActionSpec);
              const ref = sameRef ? REF : "c-github-2";
              const input = call(path);
              const request: ActionWrite = {
                kind: "action",
                effect: at.effect,
                passesOn: false,
                yeses: typed(store, yeses, ref, at, input),
              };
              const all = sameRef && sameAction && samePlace && sameDescription && sameMark;
              const label = JSON.stringify({
                sameRef,
                sameAction,
                path,
                sameDescription,
                sameMark,
              });
              cases++;
              expect(cover(request, { kind: "firstmate" }), label).toEqual(
                all ? { goes: "place" } : { asks: true, screen: false },
              );
              // With the place forgotten, only the task's own yes is left to cover it.
              yeses.forget(
                REF,
                "write",
                scopeOf(spec(description), call(`${REPO}/issues/7/comments`)).key,
              );
              expect(
                cover(request, { kind: "task", taskId: "t-1", reader: false, mode: "full" }),
                label,
              ).toEqual(all ? { goes: "task" } : { asks: true, screen: true });
              expect(
                cover(request, { kind: "task", taskId: "t-2", reader: false, mode: "full" }),
                label,
              ).toEqual({
                asks: true,
                screen: true,
              });
            }
    expect(cases).toBe(2 * 2 * 3 * 2 * 2);
  });

  it("R4: the Settings rule covers a write only when its sign-in, action and description match, in any place", () => {
    let cases = 0;
    const paths = [
      `${REPO}/issues/7/comments`,
      "/repos/octo/other/issues/7/comments",
      "/user/repos",
    ];
    for (const sameRef of BOOLS)
      for (const sameAction of BOOLS)
        for (const sameDescription of BOOLS)
          for (const path of paths) {
            const store = new IntegrationSettingsStore(scratchDir("infinitary-cover-rule-"));
            const yeses = new IntegrationYeses(store, undefined, () => 1_765_000_000_000);
            // Always allow on the whole action keeps its signature, as `IntegrationsService.setRule` does.
            store.writeApprovals({ [REF]: { write: actionSignature(spec(description)) } });
            const base = spec(
              sameDescription ? description : "Send a write to the GitHub REST API",
            );
            const at = sameAction
              ? base
              : ({ ...base, name: "write-file" } as IntegrationActionSpec);
            const ref = sameRef ? REF : "c-github-2";
            const input = call(path);
            const request: ActionWrite = {
              kind: "action",
              effect: at.effect,
              passesOn: false,
              yeses: typed(store, yeses, ref, at, input),
            };
            const all = sameRef && sameAction && sameDescription;
            const label = JSON.stringify({ sameRef, sameAction, sameDescription, path });
            cases++;
            expect(cover(request, { kind: "panel" }), label).toEqual(
              all ? { goes: "always" } : { asks: true, screen: false },
            );
          }
    expect(cases).toBe(2 * 2 * 2 * 3);
  });

  it("closes the split: one write to another repository that goes on a place yes as an action call asks through that connection as an API write", () => {
    const { store, yeses } = kept();
    const at = spec(description);
    const input = call(`${REPO}/issues/7/comments`);
    const asAction = cover(
      {
        kind: "action",
        effect: "changes",
        passesOn: false,
        yeses: typed(store, yeses, REF, at, input),
      },
      { kind: "task", taskId: "t-other", reader: false, mode: "full" },
    );
    expect(asAction).toEqual({ goes: "place" });
    const asApi = cover(
      {
        kind: "api",
        signIn: { via: "project" },
        own: false,
        runStart: () => false,
        allowance: STANDING.card,
        standing: () => STANDING,
        connection: () => REF,
      },
      { kind: "task", taskId: "t-other", reader: false, mode: "full", project: true },
    );
    expect(asApi).toEqual({
      asks: true,
      keep: { why: "it goes outside this task's own project, so it asks the captain", soft: false },
      passedNothing: STANDING.card,
      through: REF,
    });
  });
});

describe("an Off action and every typed yes", () => {
  /** The integrations service over the GitHub binding, its writes recorded instead of sent. */
  function service() {
    const store = new IntegrationSettingsStore(scratchDir("infinitary-cover-off-"));
    const writes: string[] = [];
    const ran = async (who: string, input: { method?: string; path: string }) => {
      writes.push(`${who} ${input.method ?? "GET"} ${input.path}`);
      return '{"id":7}';
    };
    const binding = githubIntegration({
      signIns: {
        stateOf: () => "ok",
        loginOf: () => "octo",
        checkNow: async () => {},
        signOut: () => {},
      },
      gateway: {
        read: (taskId, input) => ran(taskId, input),
        readAsSeat: (input) => ran("seat", input),
        write: (taskId, input) => ran(taskId, input),
        writeAsSeat: (input) => ran("seat", input),
        readAsPanel: (panel, input) => ran(panel, input),
        writeAsPanel: (panel, input) => ran(panel, input),
      },
    });
    const kept = new Map<string, IntegrationAsk>();
    const allowances = new Map<string, IntegrationAllowance[]>();
    const integrations = new IntegrationsService({
      bindings: [binding],
      store,
      asks: {
        keep: (_taskId, ask) => {
          kept.set(ask.id, ask);
        },
        keepForFirstmate: (ask) => {
          kept.set(ask.id, ask);
          return `integration-ask-${ask.id}`;
        },
        keepForPanel: (ask) => {
          kept.set(ask.id, ask);
          return { card: `integration-ask-${ask.id}` };
        },
        present: () => {},
        take: (_taskId, id) => {
          const ask = kept.get(id);
          if (!ask || ask.sentAt !== undefined) return { refused: "already taken or absent" };
          ask.sentAt = 1;
          return { ask };
        },
        record: () => {},
        allow: (taskId, allowance) => {
          allowances.set(taskId, [...(allowances.get(taskId) ?? []), allowance]);
        },
        allowances: (taskId) => allowances.get(taskId) ?? [],
      },
    });
    const reason = "Reply on the issue the task fixed.";
    const input = { method: "POST", path: `${REPO_PATH}/issues/7/comments`, body: "{}" };
    const calls = {
      task: () => integrations.forTask("t-1").call("GitHub", "write", input, undefined, reason),
      firstmate: () => integrations.call({ kind: "firstmate" }, "GitHub", "write", input, reason),
      panel: () =>
        integrations
          .forPanel({
            key: "workspace:meter-board",
            title: "Meter board",
            uses: [{ integration: "GitHub", actions: ["write"], why: "Replies on issues." }],
          })
          .call("GitHub", "write", input),
    };
    const latest = () => [...kept.values()].at(-1)?.id ?? "";
    return { store, integrations, writes, calls, latest };
  }

  const REPO_PATH = "/repos/octo/meterlab";
  const FORMS = ["rule", "place", "task"] as const;

  it("R3: an Off action runs for no caller, whichever typed yeses were kept for it", async () => {
    let cases = 0;
    for (let held = 0; held < 2 ** FORMS.length; held++)
      for (const caller of ["task", "firstmate", "panel"] as const) {
        const f = service();
        const has = (form: (typeof FORMS)[number]) => (held & (1 << FORMS.indexOf(form))) !== 0;
        // Each yes is kept through the captain's own click, as the app keeps it.
        if (has("task")) {
          await f.calls.task();
          await f.integrations.sendAsk("t-1", f.latest(), "task");
        }
        if (has("place")) {
          await f.integrations.forTask("t-2").call(
            "GitHub",
            "write",
            {
              method: "POST",
              path: `${REPO_PATH}/issues/9/comments`,
              body: "{}",
            },
            undefined,
            "Reply on another issue.",
          );
          await f.integrations.sendAsk("t-2", f.latest(), "always");
        }
        if (has("rule")) f.integrations.setRule("github", "write", true);
        const label = JSON.stringify({ caller, held: FORMS.filter(has) });
        // Before the switch, the yeses kept let the call run: the rule and a place for anyone, the task yes for its crewmate.
        const covers = has("rule") || has("place") || (has("task") && caller === "task");
        const ranBefore = f.writes.length;
        await f.calls[caller]();
        expect(f.writes.length - ranBefore, label).toBe(covers ? 1 : 0);
        const settings = f.store.read();
        f.store.write({ ...settings, github: { ...settings.github, off: ["write"] } });
        const before = f.writes.length;
        const answer = await f.calls[caller]();
        cases++;
        expect(answer.refused, label).toBe("refused");
        expect(answer.text, label).toContain("is off");
        expect(f.writes.length, label).toBe(before);
      }
    expect(cases).toBe(8 * 3);
  });
});
