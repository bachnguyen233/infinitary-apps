import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { modelDisplayName } from "../../src/shared/modelDisplayName";
import {
  crewModelName,
  crewModelNameLayout,
  crewModelNames,
  crewPlaneCounts,
  crewSummary,
} from "./crew";
import { crewRoster } from "./crewRoster";
import { type LaunchedApp, launchApp } from "./launch";
import { CANCEL_PROMPT_MARKER, SPAWN_PROMPT_MARKER } from "./mockProvider";
import { promptInput } from "./prompt";
import { expandDock, expectRecordBody, hideRecord, pressRow, recordCard, taskFact } from "./rails";
import { setThemeViaSettings } from "./theme";
import { focusOn } from "./windowKeys";

const roster = (count: number) => crewRoster(count);

/** Each choice's pill in Settings → Appearance → Crew labels. */
async function chooseLabels(page: Page, label: "Model" | "Task key" | "Short title" | "Off") {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Appearance", exact: true }).click();
  await page.locator('[data-setting="crew-labels"]').getByText(label, { exact: true }).click();
}

// The labels' choice (INF-13224's plan, the captain's words: "a choice between
// a few options: model name, task key, or a short max-3-word desc of the task").
const LONG_TITLE = "Plan crewmate labels: model, task key or short description";
// LONG_TITLE's first three words, cut where a task has no short title of its own.
const LONG_TITLE_CUT = "Plan crewmate labels…";
const SHORT_TITLE = "Crew label choice";

// Short title is the default (the captain's words: "let's make the "short
// title" the default crew label in the animation area").
test("crew labels default to short titles, change at once and survive restart independently of window storage", async () => {
  const fixture = await crewRoster(6, {
    title: (index) => (index === 1 ? LONG_TITLE : `Label example ${index + 1}`),
    shortTitle: (index) => (index === 0 ? SHORT_TITLE : undefined),
  });
  let app: LaunchedApp = await launchApp({ ...fixture, withMockProvider: true });
  const expected: [string, string] = [
    modelDisplayName(fixture.models[0]),
    modelDisplayName(fixture.models[1]),
  ];
  try {
    const { page } = app;
    await expect(crewModelNames(page)).toHaveCount(6);
    await expect(crewModelName(page, "label-crew-0")).toHaveText(SHORT_TITLE);
    await expect(crewModelName(page, "label-crew-1")).toHaveText(LONG_TITLE_CUT);
    const view = await page.evaluate(() => window.infinitary.models.slots());
    const rows = [...view.models, ...view.byName];
    for (const model of fixture.models)
      expect(
        rows.find((row) => row.provider === model.provider && row.id === model.id)?.label,
      ).toBe(model.label);
    const board = await page.evaluate(() => window.infinitary.tasks.board());
    expect(board.tasks.find((task) => task.id === "label-crew-0")?.model).toBe(
      `${fixture.models[0].provider}/${fixture.models[0].id}`,
    );
    const evidence = {
      catalog: fixture.models.map((model) =>
        rows.find((row) => row.provider === model.provider && row.id === model.id),
      ),
      assignments: board.tasks.map(({ id, model }) => ({ id, model })),
      visible: await crewModelNames(page).allTextContents(),
      hiddenAfterRestart: false,
      shownAgain: false,
      hiddenBehindRecordAndRestored: false,
    };
    await page.emulateMedia({ reducedMotion: "reduce" });
    mkdirSync(test.info().outputPath("crew-model-labels"), { recursive: true });
    await page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/default-dark.png"),
    });
    // Pointing at a name is pointing at its crewmate: its summary carries
    // the complete model name, and leaving it or Esc closes it.
    await crewModelName(page, "label-crew-1").hover();
    await expect(crewSummary(page)).toHaveAttribute("data-crew-summary", "label-crew-1");
    await expect(taskFact(crewSummary(page), "model")).toHaveText(expected[1]);
    await page.mouse.move(12, 12);
    await expect(crewSummary(page)).toHaveCount(0);
    await crewModelName(page, "label-crew-1").hover();
    await expect(crewSummary(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(crewSummary(page)).toHaveCount(0);
    // Current main uses records in the card stack: their hidden/inert frame
    // must also hide names and inspection, then restore the single orbit.
    const task = board.tasks.find((task) => task.id === "label-crew-0");
    if (!task) throw new Error("The seeded task record is missing");
    await focusOn(crewModelName(page, "label-crew-1"));
    await expect(crewSummary(page)).toBeVisible();
    await expandDock(page, "now");
    await pressRow(page, task.key);
    await expect(recordCard(page)).toHaveAttribute("data-task-record", task.id);
    await expectRecordBody(page);
    await expect(crewModelNames(page)).toHaveCount(0);
    await expect(crewSummary(page)).toHaveCount(0);
    await hideRecord(page).click();
    await expect(crewModelNames(page)).toHaveCount(6);
    evidence.hiddenBehindRecordAndRestored = true;
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Appearance", exact: true }).click();
    const choice = (on: Page, label: string) =>
      on.locator('[data-setting="crew-labels"]').getByRole("radio", { name: label, exact: true });
    await expect(choice(page, "Short title")).toBeChecked();
    await page.keyboard.press("Escape");
    await chooseLabels(page, "Model");
    await page.keyboard.press("Escape");
    await expect(crewModelName(page, "label-crew-0")).toHaveText(expected[0]);
    await expect(crewModelName(page, "label-crew-1")).toHaveText(expected[1]);
    // A task key shows in the code font, as keys do everywhere.
    await chooseLabels(page, "Task key");
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
            .crewLabels,
      )
      .toBe("key");
    await page.keyboard.press("Escape");
    const keyOf = (id: string) => board.tasks.find((row) => row.id === id)?.key ?? "";
    await expect(crewModelName(page, "label-crew-0")).toHaveText(keyOf("label-crew-0"));
    await expect(crewModelName(page, "label-crew-1")).toHaveText(keyOf("label-crew-1"));
    const fonts = await crewModelName(page, "label-crew-0").evaluate((element) => {
      const mono = document.createElement("span");
      mono.style.fontFamily = "var(--font-mono)";
      document.body.append(mono);
      const read = {
        label: getComputedStyle(element).fontFamily,
        mono: getComputedStyle(mono).fontFamily,
      };
      mono.remove();
      return read;
    });
    expect(fonts.label).toBe(fonts.mono);
    await page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/task-keys.png"),
    });
    // A short title as written, else the title's first three words.
    await chooseLabels(page, "Short title");
    await page.keyboard.press("Escape");
    await expect(crewModelName(page, "label-crew-0")).toHaveText(SHORT_TITLE);
    await expect(crewModelName(page, "label-crew-1")).toHaveText(LONG_TITLE_CUT);
    await expect(crewModelName(page, "label-crew-2")).toHaveText("Label example 3");
    await page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/short-titles.png"),
    });
    await chooseLabels(page, "Off");
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
            .showCrewModelNames,
      )
      .toBe(false);
    await page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/setting-off.png"),
    });
    await page.keyboard.press("Escape");
    await expect(crewModelNames(page)).toHaveCount(0);
    await page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/hidden.png"),
    });
    await setThemeViaSettings(page, "light");
    expect(
      (await page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
        .showCrewModelNames,
    ).toBe(false);
    await app.close();
    for (const name of [
      "Local Storage",
      "Session Storage",
      "IndexedDB",
      "databases",
      "WebStorage",
    ]) {
      // e2e-fixture: mutation -- Prove saved crew labels survive loss of window caches or the account catalog.
      rmSync(join(fixture.userDataDir, name), { recursive: true, force: true });
    }
    app = await launchApp({ ...fixture, withMockProvider: true });
    // Hidden names must not remove the seeded crew. Formation tuning is owned
    // by the orbit tests, not by this restart/persistence journey.
    await expect
      .poll(async () => (await crewPlaneCounts(app.page)).reduce((sum, count) => sum + count, 0))
      .toBe(6);
    await expect(crewModelNames(app.page)).toHaveCount(0);
    expect(
      (await app.page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
        .showCrewModelNames,
    ).toBe(false);
    evidence.hiddenAfterRestart =
      (await app.page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
        .showCrewModelNames === false;
    await app.page.getByRole("button", { name: "Settings", exact: true }).click();
    await app.page.getByRole("tab", { name: "Appearance", exact: true }).click();
    await expect(choice(app.page, "Off")).toBeChecked();
    await app.page
      .locator('[data-setting="crew-labels"]')
      .getByText("Model", { exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await app.page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
            .showCrewModelNames,
      )
      .toBe(true);
    await app.page.keyboard.press("Escape");
    await expect(crewModelNames(app.page)).toHaveCount(6);
    evidence.shownAgain =
      (await app.page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
        .showCrewModelNames === true;
    writeFileSync(
      test.info().outputPath("crew-model-labels/behavior.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
    );
    await app.page.emulateMedia({ reducedMotion: "reduce" });
    await crewModelNameLayout(app.page);
    await app.page.screenshot({
      animations: "disabled",
      path: test.info().outputPath("crew-model-labels/restored-light.png"),
    });
  } finally {
    await app.close();
  }
});

// Labels show only while the one orbit has twelve crew or fewer: the captain
// raised it from eight (INF-1179) with "actually let's increase the threshold to 12".
test("labels switched off stay off while the crew grows past twelve and back", async () => {
  const count = 12;
  const fixture = await roster(count);
  // Only the local mock may serve new turns. The existing isolated idle tasks
  // keep their assigned identities even when their catalog is unavailable.
  // e2e-fixture: mutation -- Prove saved crew labels survive loss of window caches or the account catalog.
  rmSync(join(fixture.userDataDir, "accounts"), { recursive: true, force: true });
  const app = await launchApp({ ...fixture, withMockProvider: true });
  const title = "Second orbit example";
  const send = async (text: string) => {
    const input = promptInput(app.page);
    await input.fill(text);
    await input.press("Enter");
  };
  const onStage = async () =>
    (await crewPlaneCounts(app.page)).reduce((sum, value) => sum + value, 0);
  const switchNames = async (label: "Model" | "Off") => {
    await chooseLabels(app.page, label);
    await app.page.keyboard.press("Escape");
  };
  const showNames = async () =>
    (await app.page.evaluate(() => window.infinitary.settings.getPreferences())).appearance
      .showCrewModelNames;
  try {
    const { page } = app;
    await expect(crewModelNames(page)).toHaveCount(count);
    await switchNames("Off");
    await expect.poll(showNames).toBe(false);
    await expect(crewModelNames(page)).toHaveCount(0);
    // One more crewmate than names show for, then back.
    await send(`${SPAWN_PROMPT_MARKER} ${title}`);
    await expect.poll(onStage, { timeout: 30_000 }).toBe(count + 1);
    await send(`${CANCEL_PROMPT_MARKER}${title}`);
    // The closing note hides the stage (INF-547), so its painted crew
    // count may still be thirteen. Dismiss the note before reading the stage.
    const notes = () => app.page.evaluate(() => window.infinitary.cards.list());
    await expect
      .poll(async () => (await notes()).map((card) => card.author))
      .toEqual(["firstmate"]);
    const [note] = await notes();
    await app.page.evaluate((id) => window.infinitary.cards.noteDone(id), note?.id ?? "");
    await expect.poll(notes).toEqual([]);
    await expect.poll(onStage, { timeout: 30_000 }).toBe(count);
    // The captain's off survived both changes.
    await expect(crewModelNames(page)).toHaveCount(0);
    expect(await showNames()).toBe(false);
    await switchNames("Model");
    await expect(crewModelNames(page)).toHaveCount(count);
  } finally {
    await app.close();
  }
});
