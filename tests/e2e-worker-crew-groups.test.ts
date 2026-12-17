import type { FullConfig } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startCrewGroups } from "../src/core/crewGroups";
import { startHelper } from "../src/core/helper/run";
import globalSetup from "./e2e/globalSetup";
import { helperHomeFixture, join_, person } from "./helpers/helperHome";
import { scratchDir } from "./helpers/scratchDirs";

vi.mock("../src/core/crewGroups", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/core/crewGroups")>();
  return { ...real, startCrewGroups: vi.fn(real.startCrewGroups) };
});
// What the journey runner's setup takes from this computer: a place in its
// load line, its microphone and the run's private TMPDIR.
vi.mock("../scripts/heavy-run-place", () => ({
  takeHeavyRunPlace: async () => ({ close: () => {} }),
}));
vi.mock("./e2e/micPreflight", () => ({ checkMicrophone: async () => {} }));
vi.mock("./helpers/runTempRoot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./helpers/runTempRoot")>()),
  openRunTempRoot: async () => ({ root: "" }),
}));

/**
 * INF-15014: about 27 journeys start the work mode in the Playwright worker's
 * own process (`workRuns` in tests/e2e/deviceFixtures.ts), which takes the
 * environment the journey runner's setup leaves, never a launched app's
 * (`hermeticEnv`). Started there, the work mode never runs the crew groups'
 * real detection, which on a Linux runner sets the ceiling of the runner's
 * own crew slice through `systemctl --user set-property`.
 */

const { home, runs } = helperHomeFixture();
const before = { ...process.env };

beforeAll(async () => {
  await globalSetup({
    configFile: `${scratchDir("infinitary-worker-crew-groups-run-")}/playwright.config.ts`,
    workers: 1,
  } as FullConfig);
});

afterAll(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
});

it("starts the work mode in a journey's worker without the crew groups' detection", async () => {
  const dataDir = scratchDir("infinitary-worker-crew-groups-");
  const joined = await join_(await (await home()).link(), dataDir, person().io);
  if (!joined.ok) throw new Error(joined.reason);
  vi.mocked(startCrewGroups).mockClear();

  const started = startHelper({ dataDir, say: () => {}, retryMs: [50], log: () => {} });
  if (!started.ok) throw new Error(started.reason);
  runs.push(started.run);

  expect(vi.mocked(startCrewGroups)).not.toHaveBeenCalled();
});
