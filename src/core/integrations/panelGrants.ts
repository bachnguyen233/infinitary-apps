import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
 * reference, the entry is tied to that connection's reference, and from
 * then on it reaches that connection alone: a rename, or a second account
 * of the same service, moves no grant. A grant saved before ties itself on
 * its first reach to the connection its name reached before several
 * accounts were possible, the connection whose own name or id it is, so a
 * panel keeps working when a second account arrives. A tie to a
 * connection since removed ties again the same way.
 *
 * One file, `userData/integrations/panel-pins.json`, 0600 in a 0700
 * folder, written whole: panel key, then the entry's name as the compared
 * form, to the connection's reference. An unreadable file reads as empty,
 * which only ties each entry again by its name.
 */

const FILE = "panel-pins.json";
const fileSchema = z.record(z.string(), z.record(z.string(), z.string()));

/** How a grant finds its connection; `pinning` sets the service-name refusal aside. */
export type GrantLookup = {
  find(name: string, rows: IntegrationRow[], pinning: boolean): IntegrationRow | IntegrationAnswer;
  nameKey(name: string): string;
  nameOf(row: IntegrationRow): string;
};

export class PanelGrants {
  private pins: Record<string, Record<string, string>> | undefined;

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
    if (!this.pins) this.pins = this.read();
    const pins = this.pins;
    const pinned = pins[panel.key]?.[name];
    const held = pinned === undefined ? undefined : rows.find((row) => row.ref === pinned);
    if (held) return held;
    const found = this.lookup.find(use.integration, rows, true);
    if (!("connection" in found)) return undefined;
    // An entry that names a reference is tied already.
    if (found.ref !== use.integration.trim()) {
      pins[panel.key] = { ...pins[panel.key], [name]: found.ref };
      this.write(pins);
    }
    return found;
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
  private read(): Record<string, Record<string, string>> {
    try {
      return fileSchema.parse(JSON.parse(readFileSync(join(this.store.root, FILE), "utf8")));
    } catch {
      return {};
    }
  }

  /** Write whole, never readable by anyone else even mid-write. */
  private write(pins: Record<string, Record<string, string>>): void {
    mkdirSync(this.store.root, { recursive: true, mode: 0o700 });
    const file = join(this.store.root, FILE);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(pins)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }
}
