import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { INTEGRATIONS_MCP_WORDS, integrationApprovalTitle } from "../../src/shared/integrations";
import { SLACK_MCP_ADDRESS } from "../../src/shared/slack";
import { NOTES_ADD_TOOL, SAMPLE_NOTES } from "../helpers/mcpStandIn";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { type LaunchedApp, launchApp } from "./launch";
import { savedMcpHome, savedMcpServer } from "./mcpSavedHome";
import { promptInput } from "./prompt";
import {
  ACCOUNTS_MARKER,
  ACCOUNTS_NOTE,
  ACCOUNTS_NOTES_NAME,
  type AccountsSeen,
  integrationAccounts,
} from "./scenarios/integrationAccounts";
import { settingsSection } from "./settings";
import { showCard, shownCard } from "./stack";
import { pressKey, runFromSearch, untilFocused } from "./windowKeys";

/**
 * Several accounts of one service (INF-14501's approved plan, part 1; the
 * captain's "in general any integration how can they all be
 * multi-accounts by default"; docs/integrations.md, "Several accounts").
 *
 * - Promised result: Settings keeps offering Notion once Notion is
 *   connected, and the second asks for its own name before anything starts;
 *   the first mate's call by Slack's own name runs nothing while two Slack
 *   workspaces are connected, and the app's answer names both; a call by one
 *   connection's own name waits on the app's card for that connection.
 * - Data: connections saved the way the app saves them, with no sign-in
 *   kept, so nothing reaches Notion or Slack; the Notes stand-in server
 *   (`tests/helpers/mcpStandIn.ts`) behind two connections the captain named.
 * - Completion signal: the form's fields, the first mate's kept answer and
 *   the card, with the notes file unchanged.
 * - Platform prerequisites: none.
 * - Shared resources: none.
 */

const NOTION_ADDRESS = "https://mcp.notion.com/mcp";
const STAND_IN = join(process.cwd(), "tests", "helpers", "mcpStandIn.ts");

let launched: LaunchedApp | undefined;

test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
});

test("Settings keeps offering Notion once it is connected, and a second asks for its name first", async () => {
  const userDataDir = savedMcpHome("infinitary-accounts-notion-", [
    savedMcpServer("mcp-notion", "Notion", NOTION_ADDRESS),
  ]);
  launched = await launchApp({ userDataDir });
  const { app, page } = launched;
  const tab = settingsSection(page, "integrations");
  await runFromSearch(app, page, "settings.integrations");
  await expect(tab.locator('[data-integration-row="mcp-notion"]')).toBeVisible();
  await pressKey(tab.locator('[data-integration-mcp-pick="Notion"]'), "Enter");
  const form = tab.locator("[data-integration-mcp-form]");
  const name = form.getByLabel(INTEGRATIONS_MCP_WORDS.name, { exact: true });
  await untilFocused(name);
  await expect(name).toHaveValue("");
  await expect(form.getByLabel(INTEGRATIONS_MCP_WORDS.runs, { exact: true })).toHaveValue(
    NOTION_ADDRESS,
  );
  await expect(tab.locator("[data-integration-mcp-signing-in]")).toHaveCount(0);
  for (const pick of ["Linear", "Atlassian"])
    await expect(
      tab.getByRole("button", { name: m.integrationsMcpAdd({ name: pick }), exact: true }),
    ).toBeVisible();
});

test("the first mate's call by Slack's own name runs nothing while two workspaces are connected, and one by a connection's name asks on its card", async () => {
  const userDataDir = savedMcpHome("infinitary-accounts-slack-", [
    savedMcpServer("mcp-slack", "Slack", SLACK_MCP_ADDRESS),
    savedMcpServer("mcp-slack-harbour", "Slack Harbour", SLACK_MCP_ADDRESS),
  ]);
  const notes = join(scratchDir("infinitary-accounts-notes-"), "notes.json");
  writeFileSync(notes, JSON.stringify({ notes: SAMPLE_NOTES }));
  // The program and its arguments as a person writes them, quoted where a folder has a space.
  const runs = `'${process.execPath}' '${STAND_IN}' stdio modern '${notes}'`;
  const seen: AccountsSeen = { answers: [] };
  launched = await launchApp({
    userDataDir,
    withMockProvider: true,
    scenarios: [integrationAccounts(seen)],
  });
  const { page } = launched;
  for (const name of ["Notes", ACCOUNTS_NOTES_NAME])
    await page.evaluate((server) => window.infinitary.integrations.addMcp(server), { name, runs });

  const input = promptInput(page);
  await input.click();
  await input.fill(ACCOUNTS_MARKER);
  await input.press("Enter");

  await expect.poll(() => seen.answers.length, { timeout: 60_000 }).toBe(1);
  const answer = seen.answers[0] ?? "";
  expect(answer).toContain(
    '"Slack" names a service with 2 connections, and the app never picks one',
  );
  for (const name of ["Slack", "Slack Harbour"])
    expect(answer).toMatch(new RegExp(`[:;] ${name} \\(connection c-[0-9a-f-]{36}\\)`));

  const title = integrationApprovalTitle(NOTES_ADD_TOOL, ACCOUNTS_NOTES_NAME);
  await expect
    .poll(
      () =>
        page.evaluate(
          async (wanted) =>
            (await window.infinitary.cards.list()).some((card) => card.title === wanted),
          title,
        ),
      { timeout: 60_000 },
    )
    .toBe(true);
  await showCard(page, title);
  await expect(shownCard(page, title)).toBeVisible();
  await expect(cardBody(page, title).locator("body")).toContainText(ACCOUNTS_NOTE);
  // The Notes server says nobody is signed in, so the connection's name alone tells it apart.
  await expect(cardBody(page, title).locator("[data-inf-ask-account]")).toHaveCount(0);
  expect(JSON.parse(readFileSync(notes, "utf8")).notes).not.toContain(ACCOUNTS_NOTE);
});
