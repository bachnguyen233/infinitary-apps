/**
 * The approval card names the account that would act once a service has two
 * connections (INF-14501 part 1, "Approval cards show the account once the
 * service has two rows"; docs/integrations.md, "Several accounts"). A card
 * for a service with one connection carries no account line.
 */
import type { IntegrationAsk } from "@shared/writeAsk";
import { describe, expect, it } from "vitest";
import { integrationApprovalCard } from "./integrationApprovalCard";

const ACCOUNT_LINE =
  '<p data-inf-ask-account>Signed in as <span class="inf-mono">sam@studio.example</span>.</p>';

const ask: IntegrationAsk = {
  id: "draft",
  kind: "integration",
  integration: "google",
  connection: "google#2",
  place: "Google (sam@studio.example)",
  action: "gmail_draft",
  label: "Draft an email",
  description: "Saves a draft in Gmail without sending it.",
  effect: "changes",
  reason: "The captain asked for a reply to the venue.",
  signature: "gmail_draft:changes",
  input: JSON.stringify({ to: "events@venue.example", subject: "Saturday" }),
  at: 1,
};
const task = { id: "task-1", title: "Reply to the venue" };

describe("the account on an integration approval card", () => {
  it("names the account on the first mate's single card, after who asks", () => {
    const body = integrationApprovalCard({
      ...ask,
      by: "firstmate",
      account: "sam@studio.example",
    }).body;
    expect(body).toContain(
      `<p>Your first mate wants to use this action. It changes something outside your project.</p>${ACCOUNT_LINE}`,
    );
  });

  it("names it at the top of a crewmate's card that offers the rest of its task", () => {
    const body = integrationApprovalCard(
      {
        ...ask,
        account: "sam@studio.example",
        scope: { key: "drafts", words: "drafts in Gmail" },
      },
      task,
    ).body;
    expect(body?.startsWith(ACCOUNT_LINE)).toBe(true);
  });

  it("names it once on a grouped card, after the line naming the place", () => {
    const body =
      integrationApprovalCard(
        [
          { ...ask, account: "sam@studio.example" },
          { ...ask, id: "draft-2", account: "sam@studio.example" },
        ],
        task,
      ).body ?? "";
    expect(body.split("data-inf-ask-account").length - 1).toBe(1);
    expect(body).toMatch(/asks to run these on [^<]*<\/p><p data-inf-ask-account>/);
  });

  it("carries no account line on a service with one connection", () => {
    for (const card of [
      integrationApprovalCard({ ...ask, by: "firstmate" }),
      integrationApprovalCard({ ...ask, scope: { key: "drafts", words: "drafts in Gmail" } }, task),
      integrationApprovalCard([ask, { ...ask, id: "draft-2" }], task),
    ])
      expect(card.body).not.toContain("data-inf-ask-account");
  });

  it("escapes an account the service gave as written", () => {
    const body = integrationApprovalCard({ ...ask, by: "firstmate", account: "<b>sam</b>" }).body;
    expect(body).toContain('<span class="inf-mono">&lt;b&gt;sam&lt;/b&gt;</span>');
  });
});
