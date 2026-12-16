import type { IntegrationActionSpec } from "../integrations/binding";
import type { IntegrationCallAudit } from "../integrations/serviceTypes";
import type { StandingDirections } from "../knowledge/directions";
import { alreadyAllowed, keptYeses } from "../tasks/alreadyAllowed";
import type { TaskService } from "../tasks/taskService";

/**
 * The one check that decides whether an outside write goes without the
 * captain's click (primitives/cards-and-consent.md, "What a yes covers"),
 * whichever tool sends it. It reads the place facts a kind declares and the
 * yeses kept in today's stores, each through its one writer, and names no
 * kind. What a yes covers is decided here alone; the integrations service
 * and the forge gateway only gather the facts, call `cover` and act on its
 * answer.
 *
 * It answers in this order:
 * 1. an unsafe data reader's write waits for the click; only a read the
 *    captain Always allowed runs for one;
 * 2. a shipping task's write to its own project goes;
 * 3. a typed yes goes: the action's Settings rule, a place that asks the
 *    captain itself, Always allow here, then Allow for this task;
 * 4. a yes of the captain's in words, which the crewmate names, goes where
 *    the write would be kept softly: on the task's own project or through
 *    the github.com sign-in; a yes from the action gate passes none;
 * 5. otherwise it asks, and a task's integration call may still be placed
 *    inside a job by the opt-in decision model (`screenCall`).
 *
 * An API write it would keep becomes a request to the write action of the
 * connection its sign-in serves (`ApiWrite.connection`), which this check
 * then answers as an action call, so one write gets the same typed yeses
 * and the same approval card from either tool. A named yes in words is read
 * first, since the crewmate named it, and passes only where step 4 says.
 */

/**
 * What let a write go, by the audit stream's approval names
 * (`IntegrationCallAudit.approval`), and the two an API write goes on:
 * its task's own project, and a yes in words the crewmate named.
 */
export type ActionSource = Extract<
  IntegrationCallAudit["approval"],
  "always" | "place-asks" | "place" | "task" | "reader"
>;
export type ApiSource = "own-project" | "words";
export type CoverSource = ActionSource | ApiSource;

/**
 * Who asks. A task carries the facts the host holds of it; those an action
 * call does not read may be left out.
 */
export type OutsideCaller =
  | { kind: "firstmate" }
  | { kind: "panel" }
  | {
      kind: "task";
      taskId: string;
      /** An unsafe data reader (docs/agents-reach.md, "An unsafe data reader"). */
      reader: boolean;
      /** The task only answers (`shape.deliverable === "answer"`). */
      answers?: boolean;
      /** The task does an outside action (docs/task-graph.md, "A side-effect task"). */
      sideEffect?: boolean;
      /** The task has a project of its own. */
      project?: boolean;
    };

/**
 * One action of a connection, its input already checked: what an
 * integration call asks. Each yes is read only when the order reaches it.
 */
export type ActionWrite = {
  kind: "action";
  effect: IntegrationActionSpec["effect"];
  /** The place receives what the call asks and may pass it on, so a reader's read never runs there. */
  passesOn: boolean;
  yeses: {
    /** The action's Settings rule is Always allow, under its current signature. */
    rule: () => boolean;
    /** The place asks the captain itself and the captain left it so (`placeAsks`). */
    placeAsks: () => boolean;
    /** Always allow here covers this place (`IntegrationYeses.placeAllows`). */
    place: () => boolean;
    /** The task's Allow for this task covers this place (`IntegrationYeses.taskAllows`). */
    task: (taskId: string) => boolean;
  };
};

/**
 * A yes the crewmate named, as it still stands on the task: its card, the
 * captain's words, and whether the action gate recorded it (`gate`), which
 * lets only the one call it stopped run, once (docs/action-gate.md, "The
 * captain's yes").
 */
export type StandingYes = { card: string; words: string; gate?: true };

/** A write sent to a forge's API by the sign-in that carries it: what `github_write` asks. */
export type ApiWrite = {
  kind: "api";
  /**
   * Whose sign-in sends it: the task project's own, the captain's
   * github.com sign-in (`via: "account"`), or an integration connection's,
   * named as the person names that integration.
   */
  signIn: { via: "project" } | { via: "account" } | { via: "connection"; name: string };
  /** The route stays inside the task's own project. */
  own: boolean;
  /**
   * A run start or rerun on the task's own project, read only for a task
   * that only answers or does an outside action, since reading it parses
   * the route's path.
   */
  runStart: () => boolean;
  /** The card, direction or `standing` the crewmate named as its yes. */
  allowance?: string;
  /** Reads whether the named yes still stands on the task, with the captain's words. */
  standing: (taskId: string, allowance: string) => StandingYes | undefined;
  /**
   * Reads the name of the connection whose write action a kept write
   * becomes a request to: the integration serving the sign-in that would
   * send it. Read only once the write is kept, since it reads the
   * integration stores. Absent, or answering undefined, where none can take it - a release file, a validation effect, an
   * unsafe data reader's write, or a task on a computer that runs work
   * whose build keeps today's ask - and the write is then kept for the
   * captain's click on the crewmate's own card.
   */
  connection?: () => string | undefined;
};

export type OutsideWrite = ActionWrite | ApiWrite;

/** Why a write waits on the captain, and whether a named yes may pass it. */
export type KeepReason = { why: string; soft: boolean };

/** The one check's answer for an action call: it goes on the named yes, or it asks. */
export type ActionCover =
  | { goes: ActionSource }
  | {
      asks: true;
      /** A task's call the decision model may still place inside a job (`screenCall`). */
      screen: boolean;
    };

/** The one check's answer for an API write. */
export type ApiCover =
  | { goes: "own-project" }
  | { goes: "words"; yes: { card: string; words: string } }
  | {
      asks: true;
      keep: KeepReason;
      /** The allowance the crewmate named, which passed nothing on this keep. */
      passedNothing?: string;
      /**
       * The connection whose write action the write becomes a request to,
       * which this check answers as an action call: a typed yes lets it go,
       * or it asks on that connection's approval card.
       */
      through?: string;
    }
  /**
   * The named yes no longer stands on the task, or it is the action gate's
   * yes for one other call: nothing is kept or sent.
   */
  | { refused: "not-standing" | "gate-yes"; allowance: string };

export type Cover = ActionCover | ApiCover;

const READER_KEEP: KeepReason = {
  // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
  why: "this task reads words strangers can write, so every write it makes, run starts included, waits for the captain",
  soft: false,
};

/** The one entry: whether this write goes without the captain's click, and why not. */
export function cover(request: ActionWrite, caller: OutsideCaller): ActionCover;
export function cover(request: ApiWrite, caller: OutsideCaller): ApiCover;
export function cover(request: OutsideWrite, caller: OutsideCaller): Cover {
  return request.kind === "action" ? coverAction(request, caller) : coverApi(request, caller);
}

/**
 * An action call: a reader runs only a read the captain Always allowed
 * themselves, on a place that does not pass it on; a place that asks
 * itself starts its reads at allow with no choice of the captain's, and
 * that start never runs a reader's read. Every other caller goes on its
 * first typed yes, and a task's Allow for this task covers only its own
 * crewmate.
 */
function coverAction(request: ActionWrite, caller: OutsideCaller): ActionCover {
  const reader = caller.kind === "task" && caller.reader;
  if (reader) {
    if (request.effect === "reads" && !request.passesOn && request.yeses.rule())
      return { goes: "reader" };
    return { asks: true, screen: false };
  }
  if (request.yeses.rule()) return { goes: "always" };
  if (request.yeses.placeAsks()) return { goes: "place-asks" };
  if (request.yeses.place()) return { goes: "place" };
  if (caller.kind === "task" && request.yeses.task(caller.taskId)) return { goes: "task" };
  return { asks: true, screen: caller.kind === "task" };
}

/**
 * An API write: why it waits on the captain instead of going at once, or
 * that it goes. It waits when it reaches past the task's own project, the
 * task only answers or does an outside action and the write is not a run
 * start or rerun on its own project (INF-729 way D), or it goes through the
 * github.com sign-in. The keep is soft (`kept-write`) where the captain's
 * yes may stand in for the click: a write on the task's own project, or
 * through the github.com sign-in, from a task that is no unsafe data
 * reader. A reader's writes, an integration connection's and a write to
 * another project through the project's own API keep the click alone
 * (INF-6987's picks: the reader's route A, and each integration action
 * keeps its Settings rule). A named yes on a soft keep goes once while it
 * still stands; one that no longer stands is refused, so nothing is kept
 * or sent; on a keep that is not soft it passes nothing.
 */
function coverApi(request: ApiWrite, caller: OutsideCaller): ApiCover {
  const keep = apiKeep(request, caller);
  if (!keep) return { goes: "own-project" };
  const reader = caller.kind === "task" && caller.reader;
  const connection = reader ? undefined : request.connection?.();
  const through = connection !== undefined ? { through: connection } : {};
  const allowance = request.allowance;
  if (allowance === undefined || caller.kind !== "task") return { asks: true, keep, ...through };
  if (!keep.soft) return { asks: true, keep, passedNothing: allowance, ...through };
  const yes = request.standing(caller.taskId, allowance);
  if (!yes) return { refused: "not-standing", allowance };
  if (yes.gate) return { refused: "gate-yes", allowance };
  return { goes: "words", yes: { card: yes.card, words: yes.words } };
}

function apiKeep(request: ApiWrite, caller: OutsideCaller): KeepReason | undefined {
  const task = caller.kind === "task" ? caller : undefined;
  if (task?.reader) return READER_KEEP;
  if (request.signIn.via === "connection")
    return {
      // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
      why: `it goes through the ${request.signIn.name} integration, and every change there asks the captain`,
      soft: false,
    };
  if (request.signIn.via === "account")
    return {
      why: task?.project
        ? // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
          "this task's project has no API where it lives, so its writes go through the captain's github.com sign-in, and each one asks the captain"
        : // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
          "this task has no project, so its writes go through the captain's github.com sign-in, and each one asks the captain",
      soft: true,
    };
  if (task?.answers && !request.runStart())
    return {
      // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
      why: "this task only answers, so every write it makes but a run start or rerun on its own project asks the captain",
      soft: request.own,
    };
  // An outside action's reply or close is the captain's to send (docs/task-graph.md,
  // "A side-effect task"), whatever constraint the task was filed with.
  if (task?.sideEffect && !request.runStart())
    return {
      // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
      why: "this task does an outside action, so every write it makes but a run start or rerun on its own project asks the captain",
      soft: request.own,
    };
  if (!request.own)
    return {
      // i18n-exempt: served to the crewmate as a tool answer or write-answered outcome
      why: "it goes outside this task's own project, so it asks the captain",
      soft: false,
    };
  return undefined;
}

/**
 * The named yes, when it still stands on the task: its card and the
 * captain's words. The host checks only that the named yes still stands
 * (`keptYeses`); whether its words cover the write is the crewmate's
 * judgment, and the host never reads them.
 */
export function standingYes(
  tasks: TaskService,
  taskId: string,
  allowance: string,
  directions?: Pick<StandingDirections, "standing">,
): StandingYes | undefined {
  const record = tasks.get(taskId);
  if (!record) return undefined;
  const yes = keptYeses(tasks, record, record.delivery?.headSha, directions).find(
    (kept) => kept.card === allowance,
  );
  if (!yes) return undefined;
  // keptYeses serves every Already allowed entry; one the action gate kept
  // names the one call it stopped, whatever its words say.
  const gate = alreadyAllowed(tasks, record).allowances.some(
    (entry) => entry.card === allowance && entry.gate !== undefined,
  );
  return { card: yes.card, words: yes.words, ...(gate ? { gate: true as const } : {}) };
}
