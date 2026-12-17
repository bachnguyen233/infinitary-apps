import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { runbookAddedLine, runbookConsentTitle } from "../../src/core/runbooks/words";
import * as m from "../../src/shared/i18n/messages.generated";
import { projectRunbookId } from "../../src/shared/runbooks";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { askFirstmate } from "./lastTurn";
import { launchApp } from "./launch";
import { resizeWindow } from "./layout";
import { APP_CATALOG_PROMPT_MARKER } from "./mockProvider";
import { heroShot, regionShot } from "./pictures";
import { servedInstructions } from "./providerRequest";
import { feedLine } from "./rails";
import { settingRow } from "./settings";
import { expectNoCard, shownCard } from "./stack";
import { pressKey } from "./windowKeys";

const GUIDE_WHEN = "When a release of the harbour site comes up.";
/** What the folder tells a crewmate when it is added, and after a push changes it. */
const CREW_ADDED = "Tag each release from main and write its notes.";
const CREW_CHANGED = "Tag each release from main after its checks pass.";

/** A project folder on `main` whose own files bring one runbook, Release. */
function harbour(): { dir: string; head: string; push(path: string, body: string): string } {
  const dir = realpathSync(scratchDir("infinitary-project-runbooks-harbour-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", dir, "-c", "user.name=Harbour", "-c", "user.email=harbour@example.com", ...args],
      { encoding: "utf8" },
    ).trim();
  git("init", "-q", "-b", "main");
  const files: Record<string, string> = {
    "README.md": "# Harbour\n",
    ".infinitary/runbooks/release/runbook.json": JSON.stringify({
      id: "release",
      name: "Release",
      description: "How a release of the harbour site goes out.",
      firstmate: "firstmate.md",
      firstmateWhen: GUIDE_WHEN,
      crew: { file: "crew.md" },
    }),
    ".infinitary/runbooks/release/firstmate.md": "Plan each release with its notes first.\n",
    ".infinitary/runbooks/release/crew.md": `${CREW_ADDED}\n`,
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "Add the release runbook");
  return {
    dir,
    head: git("rev-parse", "HEAD"),
    /** One file changed straight on `main`, as a teammate's push lands; answers its commit. */
    push(path, body) {
      writeFileSync(join(dir, path), body);
      git("commit", "-q", "-a", "-m", "Change the release runbook");
      return git("rev-parse", "HEAD");
    },
  };
}

// Intent: INF-14675's approved plan, part 1 (INF-14682), done-when 1 and 2: a runbook in a
// repository's own .infinitary/runbooks arrives off under its project in Settings, Runbooks,
// serves nothing until the captain's Add it on the add card, which names where it comes from
// and what it reaches, and then guides the first mate for that project. Done-when 3: a change the
// captain did not merge waits beside it, Before and After, until Apply. Real git folder,
// isolated home, scripted first mate; no account or shared resource.
// biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixture argument before testInfo.
test("a project's own runbook arrives off and turns on only through its add card", async ({}, testInfo) => {
  test.setTimeout(360_000);
  const source = harbour();
  const at = await launchApp({ withMockProvider: true });
  const { page } = at;
  try {
    const { repo } = await page.evaluate(
      (path) => window.infinitary.repos.setup({ kind: "adopt", path, name: "harbour" }),
      source.dir,
    );
    const id = projectRunbookId(repo.id, "release");
    const book = () =>
      page.evaluate(
        async (id) => (await window.infinitary.settings.getRunbooks()).find((one) => one.id === id),
        id,
      );
    // The project files' reader looks at each repository once a minute, so a folder just added
    // shows its runbooks after the next look.
    await expect
      .poll(async () => (await book())?.project?.commit, { timeout: 90_000 })
      .toBe(source.head);
    expect((await book())?.enabled).toBe(false);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Runbooks", exact: true }).click();
    await resizeWindow(at.app, page, { width: 1280, height: 900 });
    const group = page.locator('[data-runbooks-group="projects"]');
    const row = settingRow(page, `runbook-${id}`);
    await expect(group.getByText(m.settingsRunbooksFromProjects(), { exact: true })).toBeVisible();
    await expect(row.locator("[data-runbook-from]")).toHaveText(
      m.settingsRunbooksProjectFrom({ repository: "harbour", commit: source.head.slice(0, 7) }),
    );
    const control = row.getByRole("switch", { name: "Release" });
    await expect(control).toHaveAttribute("aria-checked", "false");
    await regionShot(group, testInfo.outputPath("project-runbooks-off.png"));

    // The switch only puts the add card up, which Settings brings forward; nothing serves before Add it.
    await pressKey(control, "Space");
    const title = runbookConsentTitle("Release");
    await expect(shownCard(page, title)).toBeVisible();
    const rows = cardBody(page, title).locator("dl").first();
    await expect(rows.locator("dt", { hasText: m.cardConsentFrom() })).toBeVisible();
    await expect(rows).toContainText(`.infinitary/runbooks/release at ${source.head.slice(0, 12)}`);
    await expect(rows.locator("dt", { hasText: m.cardConsentReaches() })).toBeVisible();
    await expect(rows).toContainText(m.cardConsentReachesProject({ project: "harbour" }));
    expect((await book())?.enabled).toBe(false);
    await regionShot(shownCard(page, title), testInfo.outputPath("project-runbooks-card.png"));

    await pressKey(page.getByRole("button", { name: "Add it", exact: true }), "Enter");
    await expectNoCard(page, title);
    await expect(feedLine(page, runbookAddedLine("Release", "harbour", undefined))).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Runbooks", exact: true }).click();
    await expect(control).toHaveAttribute("aria-checked", "true");
    await regionShot(group, testInfo.outputPath("project-runbooks-on.png"));
    const evidence =
      testInfo.repeatEachIndex === 0 ? process.env.INFINITARY_TASK_EVIDENCE_DIR : undefined;
    if (evidence)
      await heroShot(at.app, page, {
        region: row,
        anchors: [group.getByText(m.settingsRunbooksFromProjects(), { exact: true })],
        name: "project-runbooks",
      });
    await page.keyboard.press("Escape");

    // A harmless switch ask records the first mate's instructions after Add it.
    await askFirstmate(
      page,
      APP_CATALOG_PROMPT_MARKER +
        JSON.stringify({ action: "runbook", value: { id, enabled: true } }),
    );
    const served = (at.mockProvider?.requestBodies() ?? []).map(servedInstructions);
    expect(
      served.some((text) => text.includes(`- ${id} (Release): for project harbour; ${GUIDE_WHEN}`)),
    ).toBe(true);

    const changed = source.push(".infinitary/runbooks/release/crew.md", `${CREW_CHANGED}\n`);
    await expect
      .poll(async () => (await book())?.project?.waiting?.commit, { timeout: 90_000 })
      .toBe(changed);
    expect((await book())?.project?.commit).toBe(source.head);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Runbooks", exact: true }).click();
    const waiting = row.locator("[data-runbook-waiting]");
    await expect(waiting).toContainText(
      m.settingsRunbooksProjectWaiting({ commit: changed.slice(0, 7) }),
    );
    const file = waiting.locator('[data-runbook-file=".infinitary/runbooks/release/crew.md"]');
    await expect(file.locator('[data-runbook-side="before"]')).toContainText(CREW_ADDED);
    await expect(file.locator('[data-runbook-side="after"]')).toContainText(CREW_CHANGED);
    await regionShot(group, testInfo.outputPath("project-runbooks-waiting.png"));
    await pressKey(
      waiting.getByRole("button", { name: m.projectFilesApply(), exact: true }),
      "Enter",
    );
    await expect(waiting).toHaveCount(0);
    await expect(row.locator("[data-runbook-from]")).toHaveText(
      m.settingsRunbooksProjectFrom({ repository: "harbour", commit: changed.slice(0, 7) }),
    );
    await expect(control).toHaveAttribute("aria-checked", "true");
  } finally {
    await at.close();
  }
});
