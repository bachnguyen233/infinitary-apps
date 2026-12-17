import { type CrewLabels, crewLabelsOf } from "@shared/preferences";
import { describe, expect, it } from "vitest";
import {
  exploreLabels,
  LABELS_STARTS,
  type LabelsOp,
  labelsAtStart,
  opWords,
} from "../../../tests/helpers/crewLabelsMove";
import { type AppDatabase, openInMemoryDatabase } from "./db";
import { SettingsStore } from "./settingsStore";

// The look an older build saves: the 40% wash and its moves already done, so
// only the crew labels change between the cases.
const OLDER_LOOK = { theme: "dark", size: 100, washStrength: 40 };
const OLDER_MARKS = ["wash-opacity-v2", "wash-default-zero-v1", "wash-default-forty-v1"];

function row(db: AppDatabase, key: string): unknown {
  const found = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return found === undefined ? undefined : JSON.parse(found.value);
}

function write(db: AppDatabase, key: string, value: unknown): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, JSON.stringify(value));
}

/** The rows as an older build leaves them, from its switch and its kept key or short title. */
function olderSaved(db: AppDatabase, showNames: boolean, kept: "key" | "short" | null): void {
  for (const mark of OLDER_MARKS) write(db, mark, true);
  write(db, "appearance", { ...OLDER_LOOK, showCrewModelNames: showNames });
  if (kept) write(db, "crew-labels", kept);
}

/**
 * What a build with the crew labels choice from before Short title became the
 * default reads (docs/saved-data-compatibility.md, "What crew labels show"):
 * the switch off is Off, else a Task key or Short title row, else Model.
 */
function olderRead(db: AppDatabase): CrewLabels {
  const look = row(db, "appearance") as { showCrewModelNames?: boolean } | undefined;
  if (look?.showCrewModelNames === false) return "off";
  const kept = row(db, "crew-labels");
  return kept === "key" || kept === "short" ? kept : "model";
}

/** What an older build writes when it saves the look: the switch, and the row only for a key or short title. */
function olderSave(db: AppDatabase, label: CrewLabels): void {
  const look = (row(db, "appearance") as object | undefined) ?? OLDER_LOOK;
  write(db, "appearance", { ...look, showCrewModelNames: label !== "off" });
  if (label === "key" || label === "short") write(db, "crew-labels", label);
  else db.prepare("DELETE FROM settings WHERE key = 'crew-labels'").run();
}

/** A build from before the choice writes its switch and leaves the row alone. */
function switchSave(db: AppDatabase, on: boolean): void {
  const look = (row(db, "appearance") as object | undefined) ?? OLDER_LOOK;
  write(db, "appearance", { ...look, showCrewModelNames: on });
}

const shown = (db: AppDatabase) => crewLabelsOf(new SettingsStore(db).getAppearance());

/** The window's save: the whole look it read, with the choice and the switch an older build reads. */
function pick(db: AppDatabase, label: CrewLabels): void {
  const settings = new SettingsStore(db);
  const look = settings.getAppearance();
  settings.setAppearance({ ...look, crewLabels: label, showCrewModelNames: label !== "off" });
}

// The captain's words: "let's make the "short title" the default crew label in
// the animation area (including swapping users who have been on the current
// default to the new default)". An older build saves a chosen Model and a
// look that never chose alike, so both move; Task key and Off stay.
describe("Short title as the crew labels' default", () => {
  it.each([
    { saved: "nothing, as on a fresh install", rows: null, reads: "short" },
    { saved: "Model", rows: { showNames: true, kept: null }, reads: "short" },
    { saved: "Task key", rows: { showNames: true, kept: "key" }, reads: "key" },
    { saved: "Short title", rows: { showNames: true, kept: "short" }, reads: "short" },
    { saved: "Off", rows: { showNames: false, kept: null }, reads: "off" },
  ] as const)("reads $reads for a look an older build saved on $saved", ({ rows, reads }) => {
    const db = openInMemoryDatabase();
    if (rows) olderSaved(db, rows.showNames, rows.kept);
    expect(shown(db)).toBe(reads);
    // An older build sharing the folder reads the same choice.
    expect(olderRead(db)).toBe(reads);
    db.close();
  });

  it("keeps a Model picked after the move through restarts and an older build's save", () => {
    const db = openInMemoryDatabase();
    olderSaved(db, true, null);
    expect(shown(db)).toBe("short");
    pick(db, "model");
    expect(shown(db)).toBe("model");
    olderSave(db, "model");
    expect(shown(db)).toBe("model");
    db.close();
  });

  // Formal verification, bounded check: every order of up to three steps, from
  // a fresh install and from each look an older build saves, run on the real
  // store and compared with the rule's own answer after each step.
  it("moves each look at most once and reads back every later choice, in every order of three steps", () => {
    const db = openInMemoryDatabase();
    const fresh = db.prepare("SELECT key, value FROM settings").all() as {
      key: string;
      value: string;
    }[];
    const snapshot = () =>
      db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[];
    const restore = (saved: { key: string; value: string }[]) => {
      db.prepare("DELETE FROM settings").run();
      const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)");
      for (const { key, value } of saved) put.run(key, value);
    };
    let read: CrewLabels | null = null;
    const apply = (op: LabelsOp) => {
      if (op.kind === "read") read = shown(db);
      else if (op.kind === "pick") pick(db, op.label);
      else if (op.kind === "older") olderSave(db, op.label);
      else switchSave(db, op.on);
    };
    const check = (expected: { label: CrewLabels }, op: LabelsOp, path: readonly LabelsOp[]) => {
      if (op.kind === "read") expect(read, opWords(path)).toBe(expected.label);
      expect(olderRead(db), opWords(path)).toBe(expected.label);
    };
    const starts = [
      // A fresh install saved nothing, which an older build reads as Model.
      {
        name: "a fresh install",
        seed: () => undefined,
        state: labelsAtStart({ name: "a fresh install", showNames: true, kept: null }),
      },
      ...LABELS_STARTS.map((start) => ({
        name: start.name,
        seed: () => olderSaved(db, start.showNames, start.kept),
        state: labelsAtStart(start),
      })),
    ];
    let orders = 0;
    for (const start of starts) {
      restore(fresh);
      start.seed();
      orders += exploreLabels(3, start.state, { snapshot, restore, apply, check });
    }
    // 6 starts, each with every order of 3 of the 11 steps.
    expect(orders).toBe(6 * 11 ** 3);
    db.close();
  });
});
