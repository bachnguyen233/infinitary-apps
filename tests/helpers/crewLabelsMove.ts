import type { CrewLabels } from "../../src/shared/preferences";

/**
 * The rule both look stores keep with Short title as the crew labels'
 * default (the captain's words: "let's make the "short title" the default crew
 * label in the animation area (including swapping users who have been on the
 * current default to the new default)"), worked out from the rule alone and
 * never from either store's code: a look on Model, chosen or never chosen,
 * reads Short title once this build has read it; Task key, Short title and
 * Off stay; and from then on every choice saved, by this build or an older
 * one sharing the folder, reads back as saved.
 */

/** One thing that can happen to a saved look, by this build or an older one. */
export type LabelsOp =
  /** This build starts and reads the look. */
  | { kind: "read" }
  /** This build's window saves a choice, after reading the look. */
  | { kind: "pick"; label: CrewLabels }
  /** An older build with the crew labels choice saves one. */
  | { kind: "older"; label: CrewLabels }
  /** A build from before the choice flips its crew model names switch. */
  | { kind: "switch"; on: boolean };

const LABELS: readonly CrewLabels[] = ["model", "key", "short", "off"];

export const LABELS_OPS: readonly LabelsOp[] = [
  { kind: "read" },
  ...LABELS.map((label) => ({ kind: "pick" as const, label })),
  ...LABELS.map((label) => ({ kind: "older" as const, label })),
  { kind: "switch", on: false },
  { kind: "switch", on: true },
];

/**
 * A look as an older build left it: its crew model names switch, and the
 * Task key or Short title it keeps beside the look, which a build from
 * before the choice leaves alone when it turns the switch off.
 */
export type LabelsStart = { name: string; showNames: boolean; kept: "key" | "short" | null };

export const LABELS_STARTS: readonly LabelsStart[] = [
  { name: "Model", showNames: true, kept: null },
  { name: "Task key", showNames: true, kept: "key" },
  { name: "Short title", showNames: true, kept: "short" },
  { name: "Off", showNames: false, kept: null },
  { name: "Off over a Task key", showNames: false, kept: "key" },
];

/** What the person sees, what a later switch on brings back, and whether the one move ran. */
export type LabelsState = { label: CrewLabels; kept: "key" | "short" | null; moved: boolean };

export function labelsAtStart(start: LabelsStart): LabelsState {
  return {
    label: start.showNames ? (start.kept ?? "model") : "off",
    kept: start.kept,
    moved: false,
  };
}

const keptOf = (label: CrewLabels): "key" | "short" | null =>
  label === "key" || label === "short" ? label : null;

export function labelsAfter(state: LabelsState, op: LabelsOp): LabelsState {
  if (op.kind === "read") {
    if (state.moved) return state;
    return state.label === "model"
      ? { label: "short", kept: "short", moved: true }
      : { ...state, moved: true };
  }
  if (op.kind === "pick") {
    const read = labelsAfter(state, { kind: "read" });
    return { ...read, label: op.label, kept: keptOf(op.label) };
  }
  if (op.kind === "older") return { ...state, label: op.label, kept: keptOf(op.label) };
  if (!op.on) return { ...state, label: "off" };
  return state.label === "off" ? { ...state, label: state.kept ?? "model" } : state;
}

/**
 * Every order of up to `depth` ops from `state`, depth first: `apply` runs an
 * op on the real store and `check` compares it with the rule's answer, then
 * `restore` puts back what `snapshot` took, so siblings start alike.
 * Answers how many orders it checked.
 */
export function exploreLabels<S>(
  depth: number,
  state: LabelsState,
  store: {
    snapshot: () => S;
    restore: (saved: S) => void;
    apply: (op: LabelsOp) => void;
    check: (expected: LabelsState, op: LabelsOp, path: readonly LabelsOp[]) => void;
  },
  path: readonly LabelsOp[] = [],
): number {
  if (depth === 0) return 1;
  let orders = 0;
  for (const op of LABELS_OPS) {
    const saved = store.snapshot();
    store.apply(op);
    const next = labelsAfter(state, op);
    store.check(next, op, [...path, op]);
    orders += exploreLabels(depth - 1, next, store, [...path, op]);
    store.restore(saved);
  }
  return orders;
}

export const opWords = (path: readonly LabelsOp[]): string =>
  path
    .map((op) =>
      op.kind === "read"
        ? "read"
        : op.kind === "switch"
          ? `switch ${op.on ? "on" : "off"}`
          : `${op.kind} ${op.label}`,
    )
    .join(" → ");
