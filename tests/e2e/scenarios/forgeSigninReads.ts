import {
  READS_ANYWHERE_MARKER,
  WRITE_ASK_ANSWER_MARKER,
  WRITE_ASK_MARKER,
  WRITE_ASK_REASON,
  WRITE_ASK_SENT_WAKE,
  writeAskCall,
} from "../apiWriteCases";
import type { Scenario } from "../mockProvider";
import { sinceLastUser } from "../providerRequest";

/**
 * The crewmate's reads and kept writes through the project's sign-in
 * (FI3-1571 pieces 3 and 4): reads past the old read list, and a write
 * that is kept, asked for on the app's approval card, and sent once.
 */
export const forgeSigninReads: Scenario =
  () =>
  ({ body, isFirstmate, wantsStream, latestUserTail }) => {
    if (isFirstmate || !wantsStream) return undefined;
    if (latestUserTail.includes(READS_ANYWHERE_MARKER)) {
      // FI3-1571 piece 3: reads past the old read list, from a project
      // kept on this computer, through the github.com sign-in.
      const { results } = sinceLastUser(body);
      const next = JSON.parse(results[1] ?? "{}").nextPath as string | undefined;
      const reads = [
        "/notifications",
        "/repos/octo/website/pulls?per_page=1",
        next ?? "/repositories/0/pulls",
        "/graphql",
      ];
      const path = reads[results.length];
      if (path) return { calls: [{ name: "github_read", args: { path } }] };
      if (results.length === reads.length) {
        return {
          calls: [
            {
              name: "report",
              args: {
                text: results.join("\n"),
                summary: "Read the notifications and both pages through the github.com sign-in.",
              },
            },
          ],
        };
      }
      return { text: "Reads reported." };
    }
    if (
      latestUserTail.includes(WRITE_ASK_MARKER) ||
      latestUserTail.includes(WRITE_ASK_ANSWER_MARKER)
    ) {
      // A write the task keeps asks on the app's approval card for the
      // sign-in's connection (the one consent model's part 3), with the
      // crewmate's reason and no card of its own.
      const { results } = sinceLastUser(body);
      if (!results.length) {
        return {
          calls: [
            {
              name: "github_write",
              args: { ...writeAskCall(latestUserTail), reason: WRITE_ASK_REASON },
            },
          ],
        };
      }
      if (results.length === 1) {
        return {
          calls: [
            {
              name: "report",
              args: {
                text: results[0] ?? "",
                summary: "The write waits on the app's approval card.",
              },
            },
          ],
        };
      }
      return { text: "The write is waiting on the captain." };
    }
    if (latestUserTail.includes(WRITE_ASK_SENT_WAKE)) {
      // The captain's click sent it once; the crewmate reports what it heard.
      const { results } = sinceLastUser(body);
      if (!results.length) {
        return {
          calls: [
            {
              name: "report",
              args: {
                text: `The answer I heard: ${latestUserTail.split("\n").find((line) => line.includes(WRITE_ASK_SENT_WAKE)) ?? ""}`,
                summary: "The captain sent the write once.",
              },
            },
          ],
        };
      }
      return { text: "The write was sent." };
    }
    return undefined;
  };
