import { execFileSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { _electron, type ElectronApplication } from "@playwright/test";
import electronPath from "electron";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../tests/helpers/scratchDirs";

/**
 * INF-14680, from INF-14670's approved plan: "on the Windows runner `powercfg
 * /requests` does the same" as a Mac's `pmset`, listing the hold while work
 * runs and not after. Windows' own list is what it sleeps by, so the
 * product's hold runs in a real Electron here. Windows lists every program's
 * requests only to an administrator, which the hosted runner's account is.
 */
const ELECTRON = electronPath as unknown as string;

/** Electron's requests under one of the headings `powercfg /requests` prints, such as EXECUTION. */
function requests(heading: string): string[] {
  const said = execFileSync("powercfg.exe", ["/requests"], { encoding: "utf8" }).split(/\r?\n/);
  const at = said.indexOf(`${heading}:`);
  if (at < 0) throw new Error(`powercfg printed no ${heading} heading:\n${said.join("\n")}`);
  const rest = said.slice(at + 1);
  const next = rest.findIndex((line) => /^[A-Z]+:$/.test(line));
  return (next < 0 ? rest : rest.slice(0, next)).filter((line) =>
    line.toLowerCase().endsWith(`\\${basename(ELECTRON).toLowerCase()}`),
  );
}

describe.runIf(process.platform === "win32")("the hold as Windows lists it", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: ElectronApplication | undefined;

  beforeAll(async () => {
    const out = scratchDir("awake-hold-entry-");
    await build({
      configFile: false,
      logLevel: "error",
      resolve: { alias: { "@core": resolve("src/core"), "@shared": resolve("src/shared") } },
      ssr: { noExternal: true, external: ["electron"] },
      build: {
        ssr: resolve("tests/fixtures/awake-hold/main.ts"),
        outDir: out,
        minify: false,
        rollupOptions: { output: { entryFileNames: "main.mjs" } },
      },
    });
    app = await _electron.launch({
      executablePath: ELECTRON,
      args: [join(out, "main.mjs"), `--user-data-dir=${scratchDir("awake-hold-data-")}`],
    });
    await vi.waitFor(async () =>
      expect(await app?.evaluate(() => globalThis.awakeHold !== undefined)).toBe(true),
    );
  });
  afterAll(() => app?.close());

  const work = (on: boolean) =>
    app?.evaluate((_electronModule, working) => globalThis.awakeHold?.setWorking(working), on);

  it("lists it under EXECUTION while work runs, never keeps the display on, and drops it after and at quit", async () => {
    expect(requests("EXECUTION")).toEqual([]);

    await work(true);
    await expect.poll(() => requests("EXECUTION")).toHaveLength(1);
    expect(requests("DISPLAY")).toEqual([]);

    await work(false);
    await expect.poll(() => requests("EXECUTION")).toEqual([]);

    await work(true);
    await expect.poll(() => requests("EXECUTION")).toHaveLength(1);
    await app?.close();
    app = undefined;
    await expect.poll(() => requests("EXECUTION")).toEqual([]);
  });
});
