import type { Scenario, ScenarioAnswer } from "../mockProvider";
import { sinceLastUser } from "../providerRequest";

/**
 * The first mate reaches a service with two connections
 * (`integrations-accounts.spec.ts`; docs/integrations.md, "Several
 * accounts"): a message carrying this marker calls Slack by the service's
 * own name, keeps what the app answered, then calls the Notes server by the
 * one connection's name the captain gave it, which waits on the app's card.
 */
export const ACCOUNTS_MARKER = "post the rehearsal time in Slack and add it to my work notes";
export const ACCOUNTS_REASON = "You asked me to share the new rehearsal time.";
export const ACCOUNTS_NOTE = "Rehearsal moves to 7 PM on Thursday";
export const ACCOUNTS_NOTES_NAME = "Work notes";
export type AccountsSeen = { answers: string[] };

export function integrationAccounts(seen: AccountsSeen): Scenario {
  return () =>
    ({ body, isFirstmate, wantsStream }) => {
      if (!isFirstmate || !wantsStream) return undefined;
      const current = sinceLastUser(body);
      if (!current.user.includes(ACCOUNTS_MARKER)) return undefined;
      const use = (
        name: string,
        action: string,
        input: Record<string, string>,
      ): ScenarioAnswer => ({
        calls: [
          {
            name: "use_integration",
            args: { name, action, input, reason: ACCOUNTS_REASON },
          },
        ],
      });
      if (current.results.length === 0)
        return use("Slack", "slack_send_message", {
          channel_id: "C0REHEARSAL",
          message: ACCOUNTS_NOTE,
        });
      if (current.results.length === 1) {
        seen.answers.push(current.results[0] ?? "");
        return use(ACCOUNTS_NOTES_NAME, "add_note", { text: ACCOUNTS_NOTE });
      }
      return { text: "The app is asking you on its card." };
    };
}
