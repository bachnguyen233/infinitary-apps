/**
 * Runs the Android emulator journeys one class at a time on the connected device, each against its own disposable
 * test home (docs/testing.md, "The Android check on request"). A journey's join link works once and the cards a
 * control raises stay, so a class that shared a home with another would read the other's leftovers.
 *
 *   ANDROID_SHAPE=<shape> node scripts/android-journeys.ts <class>[,<class>...]
 *
 * First build once with `:app:fetchJourneyInputs`, which builds and downloads every file `connectedDebugAndroidTest`
 * reads. Then for each class: start `scripts/phone-test-home.ts`, ask it for a join link, `adb reverse` the link's port,
 * the control's port and its stand-in push relay's port so the emulator reaches them at 127.0.0.1, uninstall the app so
 * no earlier join survives, run the class through Gradle offline with `joinLink` and `control` as instrumentation
 * arguments, and stop the home. A part that joins a second computer (`secondHome` in scripts/android-test-plan.ts) has
 * the test home start it first, so its link's and control's ports are forwarded too; the journey's own `second-home`
 * then answers with that same computer. A part that starts a computer that keeps a copy (`standby`) learns its port only
 * once the journey starts it, so while that class runs the runner reads `standby-state` each second and forwards each
 * port it lists. A part that is a kit test (`kit`) installs no app: the class runs as a JVM test on this computer with
 * its home's control address in `PHONE_TEST_HOME`, and a test of it that skipped fails the part. `ANDROID_SHAPE` names the
 * emulator shape the job runs on (scripts/android-devices.ts; the base `compact` when unset): each class is told what the
 * shape is and the lowest scene level it must hold, and a device control (scripts/android-device-control.ts) is forwarded
 * for the journeys that fold the emulator. The last lines name the build's milliseconds and each class's; a class's are
 * the times `scripts/android-part-times.json` keeps. A run with a failed class then names the failed classes and prints
 * each failed test's words from its JUnit report, so the job's log keeps them once the reports' artifact expires.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { adb as consoleAdb, startDeviceControl } from "./android-device-control.ts";
import {
  ANDROID_SHAPE_SPECS,
  type AndroidShape,
  BASE_SHAPE,
  FOLD_STATES_FILE,
  foldStatesFromZero,
} from "./android-devices.ts";
import { keepAndroidJourneyPass, readAndroidJourneyPasses } from "./android-journey-passes.ts";
import { ANDROID_PARTS, type AndroidPartRow } from "./android-test-plan.ts";

const REPO = resolve(import.meta.dirname, "..");
const PACKAGE = "com.getinfinitary.app";

/**
 * The ports an `infinitary://join` link and a control address name, which the emulator must reach at 127.0.0.1: the
 * link's own address and each `also` address, and the control's.
 */
export function portsOf(link: string, control: string): number[] {
  const query = new URL(link).searchParams;
  const named = [...(query.get("at") ?? "").split(","), ...(query.get("also") ?? "").split(",")].filter(Boolean);
  const ports = [...named.map((address) => Number(address.split(":").at(-1))), Number(new URL(control).port)];
  if (named.length === 0 || ports.some((port) => !Number.isInteger(port) || port <= 0))
    throw new Error(`The link ${link} or control ${control} names no port`);
  return [...new Set(ports)];
}

function adb(...args: string[]) {
  const result = spawnSync("adb", args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`adb ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

/**
 * Gives the foldable emulator's device states the numbers its system image maps to postures (`foldStatesFromZero`), then
 * restarts the framework so the device state service reads them. Root is needed to read and write the service's file,
 * and each command takes it from the Google APIs image's `su 0` rather than `adb root`, which restarts adbd: that restart
 * can drop the connection before `adb root` hears adbd's answer, and it then fails with "closed" though adbd went root.
 * `sys.boot_completed` is cleared first so the wait sees this start, not the first boot.
 */
async function alignFoldStates(scratch: string) {
  const xml = adb("shell", `su 0 cat ${FOLD_STATES_FILE}`);
  const aligned = foldStatesFromZero(xml);
  if (aligned === xml) return;
  const local = join(scratch, "device_state_configuration.xml");
  const staged = "/data/local/tmp/device_state_configuration.xml";
  writeFileSync(local, aligned);
  adb("push", local, staged);
  adb("shell", `su 0 cp ${staged} ${FOLD_STATES_FILE}`);
  adb("shell", "su 0 sh -c 'setprop sys.boot_completed 0 && stop && start'");
  for (let waited = 0; waited < 180_000; waited += 2000) {
    await sleep(2000);
    const booted = spawnSync("adb", ["shell", "getprop", "sys.boot_completed"], { encoding: "utf8" }).stdout.trim() === "1";
    if (booted && /mCommittedState=Optional\[DeviceState\{identifier=\d/.test(adb("shell", "dumpsys", "device_state"))) {
      console.log("The foldable's device states now count from 0");
      return;
    }
  }
  throw new Error("The framework did not come back within 3 minutes after the foldable's device states were renumbered");
}

async function startHome(scratch: string, live: boolean, starts: readonly string[]): Promise<{ child: ChildProcess; control: string }> {
  const output = join(scratch, "home.json");
  rmSync(output, { force: true });
  const child = spawn(process.execPath, ["scripts/phone-test-home.ts", output, ...starts], {
    cwd: REPO,
    stdio: ["ignore", "inherit", "inherit"],
    env: live ? { ...process.env, INFINITARY_LIVE_PUSH_RELAY: "1" } : process.env,
  });
  for (let waited = 0; waited < 180_000; waited += 500) {
    if (child.exitCode !== null) throw new Error(`The test home ended with ${child.exitCode} before it was ready`);
    if (existsSync(output) && readFileSync(output, "utf8").trim() !== "") {
      const { url } = JSON.parse(readFileSync(output, "utf8")) as { url: string };
      return { child, control: url };
    }
    await sleep(500);
  }
  child.kill();
  throw new Error("The test home was not ready in 3 minutes");
}

function stopHome(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null) return done();
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 15_000).unref();
  });
}

/** Gradle rewrites its results for each class, so each class's are copied where the workflow keeps them. */
function keepResults(testClass: string, kit = false): string {
  const kept = join(REPO, "android/app/build/journey-results", testClass.split(".").at(-1)!);
  const build = join(REPO, kit ? "android/kit/build" : "android/app/build");
  mkdirSync(kept, { recursive: true });
  for (const folder of kit ? ["reports/tests", "test-results/test"] : ["reports/androidTests", "outputs/androidTest-results"])
    if (existsSync(join(build, folder))) cpSync(join(build, folder), join(kept, folder), { recursive: true });
  return kept;
}

/**
 * The most of one failed test's words the log keeps. A journey's own message holds at most its screen's dump
 * (`DUMP_LIMIT`, 8,000 characters, in Journey.kt) or its page's parts (`PAGE_WORDS_LIMIT`, 6,000, in TalkJourney.kt)
 * beside its reason and frames, so those print whole; a longer one, such as a message carrying a device log, is cut at a
 * line's end.
 */
const FAILURE_WORDS_LIMIT = 12_000;

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

const xmlText = (text: string) =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, name: string) =>
    name.startsWith("#x") ? String.fromCodePoint(Number.parseInt(name.slice(2), 16))
    : name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1)))
    : XML_ENTITIES[name]!);

const xmlAttribute = (tag: string, name: string) => {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : xmlText(value);
};

/** Each test of a JUnit report, with its failure's or error's text when it did not pass. */
function testCases(report: string): { className: string; name: string; words?: string }[] {
  return [...report.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, tag, body = ""]) => {
    const failure = /<(failure|error)\b[^>]*?(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const words = failure ? xmlText(failure[2] ?? "") : undefined;
    return { className: xmlAttribute(tag!, "classname") ?? "", name: xmlAttribute(tag!, "name") ?? "", words };
  });
}

/** A failure's lines up to `FAILURE_WORDS_LIMIT`, then how many lines the log leaves out. */
function cutWords(words: string): string[] {
  const text = words.trimEnd();
  if (text.length <= FAILURE_WORDS_LIMIT) return text.split("\n");
  const lineEnd = text.lastIndexOf("\n", FAILURE_WORDS_LIMIT);
  const kept = text.slice(0, lineEnd > 0 ? lineEnd : FAILURE_WORDS_LIMIT);
  const left = text.slice(kept.length).replace(/^\n/, "").split("\n").length;
  return [...kept.split("\n"), `… ${left} more lines left out of the log`];
}

/**
 * The log's lines for a class that failed, read from its JUnit reports: each failed test's own words, its assertion
 * message and the frames that name the journey's line. The reports are kept as a three-day artifact, so these lines are
 * the failure's only record after that. A report Gradle left from another class names none of this one's tests.
 */
export function failureLines(testClass: string, reports: readonly string[]): string[] {
  const cases = reports.flatMap(testCases).filter((each) => each.className === testClass);
  if (cases.length === 0) return [`${testClass}: no JUnit result names it`];
  const failures = cases.filter((each) => each.words !== undefined);
  if (failures.length === 0) return [`${testClass}: its JUnit results name no failed test`];
  return failures.flatMap(({ name, words }) => [`${testClass}.${name} failed:`, ...cutWords(words!).map((line) => `  ${line}`)]);
}

/** Every JUnit report under a class's kept results. */
function keptReports(kept: string): string[] {
  return readdirSync(kept, { recursive: true, encoding: "utf8" })
    .filter((path) => /(^|\/)TEST-[^/]*\.xml$/.test(path))
    .map((path) => readFileSync(join(kept, path), "utf8"));
}

function gradle(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const child = spawn("./gradlew", ["--stacktrace", ...args], { cwd: join(REPO, "android"), stdio: "inherit", env });
  return new Promise((done) => {
    child.once("error", () => done(1));
    child.once("exit", (code) => done(code ?? 1));
  });
}

/**
 * A class's run is offline: an online Gradle run checks again for each file it recorded missing a day or more ago, and
 * on a runner Maven Central refuses, that check waits out the job's seven tries, about five minutes, before Gradle goes
 * on with what it holds. The build before the first class fetched every file this reads, so offline it waits for none.
 */
function runClass(testClass: string, link: string, control: string, extra: Record<string, string | number>): Promise<number> {
  const prefix = "-Pandroid.testInstrumentationRunnerArguments";
  return gradle([
    "--offline",
    ":app:connectedDebugAndroidTest",
    `${prefix}.class=${testClass}`,
    `${prefix}.joinLink=${link}`,
    `${prefix}.control=${control}`,
    ...Object.entries(extra).map(([name, value]) => `${prefix}.${name}=${value}`),
  ]);
}

/** Gradle's arguments for one kit class. It tracks no environment, so without `--rerun` a new home could read as done. */
const kitTest = (testClass: string) => [":kit:test", "--rerun", "--tests", testClass];

/** Whether a JUnit report shows every test of a class run: a kit class that met no home skips its tests and passes. */
export function everyTestRan(report: string): boolean {
  const suite = /<testsuite [^>]*>/.exec(report)?.[0] ?? "";
  return Number(/ tests="(\d+)"/.exec(suite)?.[1] ?? 0) > 0 && / skipped="0"/.test(suite);
}

/** A kit class beside its home, offline for the reason `runClass` gives. */
async function runKitClass(testClass: string, control: string): Promise<number> {
  const code = await gradle(["--offline", ...kitTest(testClass)], { ...process.env, PHONE_TEST_HOME: control });
  if (code !== 0) return code;
  if (everyTestRan(readFileSync(join(REPO, `android/kit/build/test-results/test/TEST-${testClass}.xml`), "utf8"))) return 0;
  console.error(`${testClass} skipped a test beside its home`);
  return 1;
}

/**
 * What a class is told about the emulator it runs on: the shape's name and, for a tier, the memory, refresh rate and width
 * class the emulator was made with and the lowest scene level the run must hold, so a journey fails when the emulator is
 * not the shape it was dealt (docs/android.md, "What a pass proves").
 */
export function shapeArguments(shape: AndroidShape, deviceControl: string): Record<string, string | number> {
  const args: Record<string, string | number> = { shape, deviceControl };
  if (shape === "compact") return args;
  const spec = ANDROID_SHAPE_SPECS[shape];
  Object.assign(args, { memoryMb: spec.memoryMb, refreshHz: spec.refreshHz, wide: spec.wide });
  Object.assign(args, { sceneFloor: spec.emulatorScene, workP95BudgetUs: spec.workP95BudgetUs });
  return args;
}

/**
 * Forwards each port the home names at `path` (`standby-state` for the computer that keeps a copy, `reach-listens` for
 * the computers a move could go to) as soon as it names it, until `running` settles: the journey starts those mid-run,
 * and the phone dials them at 127.0.0.1. The home is told each port once it is forwarded (`reach-forwarded-<port>`), so
 * a journey that dials at once waits for it.
 */
async function forwardListening(control: string, path: string, running: Promise<number>) {
  let ended = false;
  void running.then(() => (ended = true));
  const forwarded = new Set<number>();
  while (!ended) {
    const answer = await fetch(`${control}/${path}`).catch(() => null);
    const listens = answer?.ok ? (((await answer.json()) as { listens?: string[] }).listens ?? []) : [];
    for (const port of listens.map((address) => Number(address.split(":").at(-1)))) {
      if (!Number.isInteger(port) || port <= 0 || forwarded.has(port)) continue;
      adb("reverse", `tcp:${port}`, `tcp:${port}`);
      forwarded.add(port);
      if (path === "reach-listens") await fetch(`${control}/reach-forwarded-${port}`, { method: "POST" }).catch(() => null);
    }
    await sleep(500);
  }
}

async function main() {
  const classes = (process.argv[2] ?? "").split(",").filter(Boolean);
  if (classes.length === 0) throw new Error("usage: node scripts/android-journeys.ts <class>[,<class>...]");
  const building = Date.now();
  const rowOf = (testClass: string): AndroidPartRow | undefined => ANDROID_PARTS.find((part) => part.test === testClass);
  const { PHONE_TEST_HOME: _, ...homeless } = process.env;
  // A kit class with no home skips its tests, so running it once here only fetches and builds what it reads.
  let built = classes.every((each) => rowOf(each)?.kit) || (await gradle([":app:fetchJourneyInputs"])) === 0;
  for (const each of classes) if (rowOf(each)?.kit) built = built && (await gradle(kitTest(each), homeless)) === 0;
  if (!built) {
    console.error("The journeys' build failed, so no journey ran");
    process.exit(1);
  }
  const buildMs = Date.now() - building;
  // The emulator's own words about its postures, so a run's log shows what the installed emulator offers a foldable.
  if (process.env.ANDROID_SHAPE === "foldable") {
    try {
      console.log(`emulator postures: ${consoleAdb("emu", "posture")}`);
    } catch (error) {
      console.log(`emulator postures: ${error}`);
    }
  }
  const shape = (process.env.ANDROID_SHAPE ?? BASE_SHAPE) as AndroidShape;
  if (shape !== BASE_SHAPE && !(shape in ANDROID_SHAPE_SPECS)) throw new Error(`No emulator shape is named ${shape}`);
  const scratch = mkdtempSync(join(tmpdir(), "android-journeys-"));
  if (shape === "foldable") await alignFoldStates(scratch);
  const deviceControl = await startDeviceControl();
  const times: Record<string, number> = {};
  const failed: string[] = [];
  const failureWords: string[] = [];
  const fail = (testClass: string, kept: string) => {
    failed.push(testClass);
    failureWords.push(...failureLines(testClass, keptReports(kept)));
  };
  const passRecord = process.env.ANDROID_JOURNEY_PASSES;
  const passed = passRecord ? readAndroidJourneyPasses(passRecord) : new Set<string>();
  const recordPass = (testClass: string, code: number) => {
    if (passRecord) keepAndroidJourneyPass(passRecord, passed, testClass, code);
  };
  for (const testClass of classes) {
    const started = Date.now();
    const row = rowOf(testClass);
    const starts = [...(row?.settings ? ["--settings"] : []), ...(row?.call ? ["--call"] : [])];
    const { child, control } = await startHome(scratch, row?.live === true, starts);
    try {
      if (row?.kit) {
        const code = await runKitClass(testClass, control);
        recordPass(testClass, code);
        const kept = keepResults(testClass, true);
        if (code !== 0) fail(testClass, kept);
        times[testClass] = Date.now() - started;
        continue;
      }
      const answer = await fetch(`${control}/link`, { method: "POST" });
      const { link } = (await answer.json()) as { link: string };
      // The stalled endpoint a `link-with-unreachable` names is the home's own for its whole life, so asking once
      // forwards it for every journey that later asks for that link.
      const stalled = (await (await fetch(`${control}/link-with-unreachable`, { method: "POST" })).json()) as { link: string };
      const ports = [...portsOf(link, control), ...portsOf(stalled.link, control)];
      // The push journey's app posts to the home's stand-in relay as it would to Infinitary's.
      const { relay } = (await (await fetch(`${control}/push-state`)).json()) as { relay: string };
      ports.push(Number(new URL(relay).port));
      if (row?.live) adb("push", join(REPO, "scripts/android-doze-post.sh"), "/data/local/tmp/doze-post.sh");
      if (row?.secondHome) {
        const second = (await (await fetch(`${control}/second-home`, { method: "POST" })).json()) as { control: string };
        const secondLink = (await (await fetch(`${second.control}/link`, { method: "POST" })).json()) as { link: string };
        ports.push(...portsOf(secondLink.link, second.control));
      }
      ports.push(deviceControl.port);
      for (const port of new Set(ports)) adb("reverse", `tcp:${port}`, `tcp:${port}`);
      // An app still joined to an earlier home opens that home out of reach and never asks to join.
      spawnSync("adb", ["uninstall", PACKAGE], { encoding: "utf8" });
      const running = runClass(testClass, link, control, shapeArguments(shape, `http://127.0.0.1:${deviceControl.port}`));
      const forwarding = [row?.standby ? "standby-state" : "", row?.reach ? "reach-listens" : ""].filter(Boolean);
      await Promise.all(forwarding.map((path) => forwardListening(control, path, running)));
      const code = await running;
      recordPass(testClass, code);
      const kept = keepResults(testClass);
      if (code !== 0) fail(testClass, kept);
    } finally {
      await stopHome(child);
      spawnSync("adb", ["reverse", "--remove-all"], { encoding: "utf8" });
    }
    times[testClass] = Date.now() - started;
  }
  rmSync(scratch, { recursive: true, force: true });
  deviceControl.server.close();
  console.log(`journey shape ${shape}`);
  console.log(`journey build ${buildMs} ms`);
  for (const [name, ms] of Object.entries(times)) console.log(`journey time ${name} ${ms} ms`);
  if (failed.length > 0) {
    console.error(`Failed journeys: ${failed.join(", ")}`);
    for (const line of failureWords) console.error(line);
    process.exit(1);
  }
}

if (process.argv[1] === import.meta.filename) await main();
