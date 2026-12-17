import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PanelIntegrationUse } from "@shared/personal/contracts";
import { undeclaredIntegrationMessage } from "@shared/personal/manifest";
import { z } from "zod";
import type { IntegrationAnswer, PanelCaller } from "./binding";
import type { IntegrationRow } from "./connectionNames";

/**
 * Each panel grant tied to its exact connection (docs/integrations.md,
 * "Several accounts"; the captain's pick on INF-14551's review, "Tie each
 * panel grant to its exact connection, saved ones included"). The first
 * time a manifest entry reaches a connection, by its name, id or
 * reference, through the lookup every caller gets, the entry is tied to
 * that connection's reference, and from then on it reaches that
 * connection alone: a rename, or a second account of the same service,
 * moves no grant. So a new entry naming a service of several connections
 * by the service's name is refused like any other caller. The panels
 * already saved when this build first starts are tied once to the
 * connection their names reached before several accounts were possible,
 * the connection whose own name or id it is (`tieSaved`), so such a panel
 * keeps working when a second account arrives, or already has two. A tie
 * to a connection since removed is looked up again the same way as a new
 * entry.
 *
 * One file, `userData/integrations/panel-pins.json`, 0600 in a 0700
 * folder, written whole on every tie: `saved`, whether the saved panels
 * are tied yet, and `pins`, panel key, then the entry's name as the
 * compared form, to the connection's reference. `saved` is set only by
 * `tieSaved`, so a quit before it leaves the next start treating its
 * loaded panels as saved again, with the ties already made kept. An
 * unreadable file reads as tied with no pins, which leaves each entry to
 * be looked up again like a new one.
 */

const FILE = "panel-pins.json";
type Pins = Record<string, Record<string, string>>;
const fileSchema = z.strictObject({
  saved: z.boolean(),
  pins: z.record(z.string(), z.record(z.string(), z.string())),
});

/** How a grant finds its connection; `pinning` sets the service-name refusal aside, for `tieSaved`. */
export type GrantLookup = {
  find(name: string, rows: IntegrationRow[], pinning: boolean): IntegrationRow | IntegrationAnswer;
  nameKey(name: string): string;
  nameOf(row: IntegrationRow): string;
};

export class PanelGrants {
  private pins: Pins | undefined;
  /**
   * The saved panels are not tied yet: every panel reaching now was loaded
   * at this start, since panels start before `tieSaved` runs, so each is a
   * saved one.
   */
  private fresh = false;

  constructor(
    /** The integrations folder's store, whose folder holds the file. */
    private readonly store: { readonly root: string },
    private readonly lookup: GrantLookup,
  ) {}

  /** The connection a manifest entry reaches, tying the entry to it the first time. */
  rowOf(
    panel: PanelCaller,
    use: PanelIntegrationUse,
    rows: IntegrationRow[],
  ): IntegrationRow | undefined {
    const name = this.lookup.nameKey(use.integration);
    const pins = this.loaded();
    const held = this.held(pins, panel.key, name, rows);
    if (held) return held;
    const found = this.lookup.find(use.integration, rows, this.fresh);
    if (!("connection" in found)) return undefined;
    if (this.tie(pins, panel, use, found)) this.write(pins);
    return found;
  }

  /**
   * Ties every entry of the panels saved before this build, once: only
   * while the file had never been written, which this write then marks.
   */
  tieSaved(panels: PanelCaller[], rows: IntegrationRow[]): void {
    const pins = this.loaded();
    if (!this.fresh) return;
    for (const panel of panels)
      for (const use of panel.uses) {
        // A tie made before this call stays: a rename since may have moved its name to another connection.
        if (this.held(pins, panel.key, this.lookup.nameKey(use.integration), rows)) continue;
        const found = this.lookup.find(use.integration, rows, true);
        if ("connection" in found) this.tie(pins, panel, use, found);
      }
    this.fresh = false;
    this.write(pins);
  }

  private held(pins: Pins, panel: string, name: string, rows: IntegrationRow[]) {
    const pinned = pins[panel]?.[name];
    return pinned === undefined ? undefined : rows.find((row) => row.ref === pinned);
  }

  /** False for an entry that names its connection's reference, which is a tie already. */
  private tie(
    pins: Pins,
    panel: PanelCaller,
    use: PanelIntegrationUse,
    row: IntegrationRow,
  ): boolean {
    if (row.ref === use.integration.trim()) return false;
    pins[panel.key] = { ...pins[panel.key], [this.lookup.nameKey(use.integration)]: row.ref };
    return true;
  }

  /** The entry of a panel's manifest that reaches this row. */
  entryOf(
    panel: PanelCaller,
    row: IntegrationRow,
    rows: IntegrationRow[],
  ): PanelIntegrationUse | undefined {
    return panel.uses.find(
      (use) => this.rowOf(panel, use, rows)?.connection.id === row.connection.id,
    );
  }

  /**
   * What a panel's call names: the connection its manifest entry of that
   * name is tied to, or else whatever the name reaches for every caller.
   */
  find(
    panel: PanelCaller,
    name: string,
    rows: IntegrationRow[],
  ): IntegrationRow | IntegrationAnswer {
    const key = this.lookup.nameKey(name);
    const use = panel.uses.find((entry) => this.lookup.nameKey(entry.integration) === key);
    const row = use ? this.rowOf(panel, use, rows) : undefined;
    return row ?? this.lookup.find(name, rows, false);
  }

  /**
   * Why a panel may not reach this row, action or event: its manifest names
   * neither. Undefined when it does. One wording, the lint's too.
   */
  refusal(
    panel: PanelCaller,
    row: IntegrationRow,
    rows: IntegrationRow[],
    what?: { action: string } | { event: string },
  ): IntegrationAnswer | undefined {
    const use = this.entryOf(panel, row, rows);
    const name = this.lookup.nameOf(row);
    if (!use) return { text: undeclaredIntegrationMessage(name), refused: "refused" };
    if (what && "action" in what && !use.actions?.includes(what.action))
      return { text: undeclaredIntegrationMessage(name, what), refused: "refused" };
    if (what && "event" in what && !use.events?.includes(what.event))
      return { text: undeclaredIntegrationMessage(name, what), refused: "refused" };
    return undefined;
  }

  /** This service is the file's one writer, so it reads it once. */
  private loaded(): Pins {
    if (this.pins) return this.pins;
    const saved = this.read();
    this.fresh = !saved.saved;
    this.pins = saved.pins;
    return this.pins;
  }

  private read(): z.infer<typeof fileSchema> {
    const file = join(this.store.root, FILE);
    if (!existsSync(file)) return { saved: false, pins: {} };
    try {
      return fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      return { saved: true, pins: {} };
    }
  }

  /** Write whole, never readable by anyone else even mid-write. */
  private write(pins: Pins): void {
    mkdirSync(this.store.root, { recursive: true, mode: 0o700 });
    const file = join(this.store.root, FILE);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ saved: !this.fresh, pins })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
}
