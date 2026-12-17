import { INTEGRATION_KIND_NAMES } from "@shared/integrations";
import type { IntegrationAnswer } from "./binding";
import type { IntegrationConnectionNames, IntegrationRow } from "./connectionNames";

/**
 * Several accounts of one service (docs/integrations.md, "Several
 * accounts"): every kind takes another connection for each account unless
 * its binding declares why it holds one (`IntegrationBinding.one`), and two
 * connections reach one service when they share a kind and the service
 * their binding names (`IntegrationConnection.service`). A call never
 * picks one of them by the service's own name or its old fixed id.
 */

/** The service a row reaches: the key it shares with its other accounts, and what callers call the service. */
export function serviceOf(row: Pick<IntegrationRow, "binding" | "connection">): {
  key: string;
  name?: string;
  id?: string;
} {
  const { binding, connection } = row;
  const own = connection.service;
  const name = own ? own.name : (binding.identity?.name ?? INTEGRATION_KIND_NAMES[binding.kind]);
  return {
    key: JSON.stringify([binding.kind, own?.key ?? null]),
    ...(name ? { name } : {}),
    ...(binding.identity ? { id: binding.identity.id } : {}),
  };
}

/** Marks each row whose service has another row now, the fact names, lookups and asks read. */
export function markShared(rows: IntegrationRow[]): void {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = serviceOf(row).key;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    if ((counts.get(serviceOf(row).key) ?? 0) > 1) row.shared = true;
    else delete row.shared;
  }
}

/**
 * The refusal of a call that names a service of several connections by the
 * service's own name or its old fixed id: it names each connection, its
 * account and its reference, and runs nothing. Undefined when the words
 * name no such service, so a row's own name, id or reference still reaches it.
 */
export function sharedServiceRefusal(
  wanted: string,
  rows: readonly IntegrationRow[],
  names: Pick<IntegrationConnectionNames, "nameKey" | "rowName">,
): IntegrationAnswer | undefined {
  const nameKey = (name: string) => names.nameKey(name);
  const key = nameKey(wanted);
  const named = rows.filter((row) => {
    if (!row.shared) return false;
    const service = serviceOf(row);
    return (service.name !== undefined && nameKey(service.name) === key) || service.id === key;
  });
  if (named.length === 0) return undefined;
  const listed = named.map((row) => accountLine(row, names.rowName(row))).join("; ");
  return {
    // i18n-exempt: words served to the agents, which stay English
    text: `"${wanted.trim()}" names a service with ${named.length} connections, and the app never picks one: ${listed}. Call again with the connection of the one you mean. When the captain's words leave which account open, ask them before anything is sent or changed.`,
    refused: "invalid",
  };
}

/** One connection as a refusal and the roster name it: its name, its account when the place says it, and its reference. */
export function accountLine(row: IntegrationRow, name: string): string {
  const account = row.connection.account;
  // i18n-exempt: words served to the agents, which stay English
  return `${name} (${account ? `signed in as ${account}, ` : ""}connection ${row.ref})`;
}

/**
 * What a shared row's list entry tells the agent (`several`): the same
 * words for every shared row, so one service with one connection costs
 * nothing more.
 */
export const SEVERAL_WORDS =
  // i18n-exempt: words served to the agents, which stay English
  "Another connection reaches the same service under another account. Name this one by its connection, say which account you used, and ask the captain before anything is sent or changed when their words leave which account open.";
