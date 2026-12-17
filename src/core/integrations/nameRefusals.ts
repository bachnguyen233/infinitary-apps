import type { IntegrationAnswer } from "./binding";
import type { IntegrationConnectionNames, IntegrationRow } from "./connectionNames";
import { IntegrationRefusal } from "./serviceTypes";

/** A connection's reference as `reconcileRows` gives it. */
export const CONNECTION_REF = /^c-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Two holders never share a name: a name is how the crew and the first mate reach one. */
export function assertNameFree(
  names: IntegrationConnectionNames,
  name: string,
  except?: string,
): void {
  if (CONNECTION_REF.test(name.trim()))
    throw new IntegrationRefusal(
      `${name.trim()} reads as a connection's reference, which the app gives. Choose another name.`,
    );
  const holder = names.holder(name, { id: except });
  if (!holder) return;
  if ("row" in holder)
    throw new IntegrationRefusal(
      `An integration is already named ${names.rowName(holder.row)}. Choose another name.`,
    );
  if ("claim" in holder)
    throw new IntegrationRefusal(
      `An integration named ${name.trim()} is being added. Choose another name.`,
    );
  if ("app" in holder)
    throw new IntegrationRefusal(
      `${name.trim()} names the app's own ${holder.app} events. Choose another name.`,
    );
  throw new IntegrationRefusal(
    `${name.trim()} belongs to your ${holder.reserved} connection${holder.signedOut ? ", even while signed out" : ""}. Choose another name.`,
  );
}

/** The answer to a name or id no connection answers to, naming those connected. */
export function unknownName(
  names: IntegrationConnectionNames,
  name: string,
  rows: IntegrationRow[],
): IntegrationAnswer {
  const connected = rows.map((row) => names.rowName(row));
  return {
    text:
      connected.length > 0
        ? `No integration named "${name}". Connected: ${connected.join(", ")}.`
        : `No integration named "${name}": nothing is connected. The captain connects one in Settings → Integrations.`,
    refused: "invalid",
  };
}
