import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import {
  PROJECT_RUNBOOK_REFUSED_KEYS,
  PROJECT_RUNBOOKS_FOLDER,
  type ProjectFileFault,
} from "@shared/projectFiles";
import {
  PROJECT_RUNBOOK_CHANGE_TEXT,
  PROJECT_RUNBOOK_CHANGED_FILES,
  type ProjectRunbookView,
  type RunbookManifest,
  runbookIdSchema,
  runbookManifestSchema,
} from "@shared/runbooks";
import { PLUGIN_BYTES_CAP, PLUGIN_FILE_CAP } from "../plugins/pluginSource";
import { checkRunbookFiles, GUIDANCE_FILES, runbookPath } from "../runbooks/runbookFiles";
import { git, writeGitBlob } from "../workspace/git";

/**
 * A repository's own runbooks as committed at one version
 * (docs/project-files.md, "Runbooks"): each folder under
 * `.infinitary/runbooks/` is one runbook, read from git's object store,
 * never the checked-out files, within the installer's tree and byte bounds
 * in place of the 64 KB cap other project files have.
 */

/** Each runbook folder at a commit by its tree, and the faults of anything else there. */
export type RunbookFolderListing = {
  trees: Map<string, string>;
  faults: ProjectFileFault[];
};

/**
 * How many runbook folders one repository may bring. Each is written to the
 * data folder before anyone agrees to it, and git stores equal files once,
 * so only a count bounds what a small repository can make a read write.
 */
export const PROJECT_RUNBOOK_FOLDERS = 20;

/** A git file mode that is a plain file; a link (120000) or a submodule is not. */
const PLAIN_FILE = /^100(644|755)$/;

/**
 * The runbook folders at a commit, at most `PROJECT_RUNBOOK_FOLDERS`: those
 * in `first` (the ones already added), then by name; any past it is a fault.
 */
export async function listRunbookFolders(
  repoDir: string,
  commit: string,
  first: ReadonlySet<string> = new Set(),
): Promise<RunbookFolderListing> {
  const listing = await git(
    repoDir,
    ["ls-tree", "-z", commit, "--", `${PROJECT_RUNBOOKS_FOLDER}/`],
    { trim: false },
  );
  const found: { folder: string; tree: string }[] = [];
  const faults: ProjectFileFault[] = [];
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [, type, object] = entry.slice(0, tab).trim().split(/\s+/);
    const path = entry.slice(tab + 1);
    const folder = path.slice(PROJECT_RUNBOOKS_FOLDER.length + 1);
    if (type !== "tree" || !object) faults.push({ kind: "unknown-file", path });
    // git holds any name, `..` included, and the folder's name becomes a path in the data folder.
    else if (!runbookIdSchema.safeParse(folder).success) faults.push({ kind: "bad-key", path });
    else found.push({ folder, tree: object });
  }
  const kept = [
    ...found.filter(({ folder }) => first.has(folder)),
    ...found.filter(({ folder }) => !first.has(folder)),
  ];
  for (const { folder } of kept.splice(PROJECT_RUNBOOK_FOLDERS))
    faults.push({ kind: "unknown-file", path: folderPath(folder) });
  return { trees: new Map(kept.map(({ folder, tree }) => [folder, tree])), faults };
}

/** The tree of one runbook folder at a commit, or undefined when the commit has none. */
export async function runbookTreeAt(
  repoDir: string,
  commit: string,
  folder: string,
): Promise<string | undefined> {
  // git peels `<rev>:<path>` with ^{tree} only as a path, so the type is asked for apart.
  const listing = await git(repoDir, ["ls-tree", "-z", commit, "--", folderPath(folder)], {
    trim: false,
  }).catch(() => "");
  const [head] = listing.split("\0");
  const [, type, object] = (head ?? "").split("\t")[0]?.trim().split(/\s+/) ?? [];
  return type === "tree" && object ? object : undefined;
}

export function folderPath(folder: string): string {
  return `${PROJECT_RUNBOOKS_FOLDER}/${folder}`;
}

/**
 * Writes one runbook folder's tree into `into` as plain files, or answers
 * the faults that keep it out: a link or submodule, a name that leaves the
 * folder, or a tree past the installer's bounds. `into` is made fresh.
 */
export async function writeRunbookTree(
  repoDir: string,
  folder: string,
  tree: string,
  into: string,
): Promise<{ written: true } | { faults: ProjectFileFault[] }> {
  const listing = await git(repoDir, ["ls-tree", "-r", "-z", "--long", tree], { trim: false });
  const files: { to: string; object: string }[] = [];
  const faults: ProjectFileFault[] = [];
  let bytes = 0;
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, type, object, size] = entry.slice(0, tab).trim().split(/\s+/);
    const path = entry.slice(tab + 1);
    if (type !== "blob" || !object || !mode || !PLAIN_FILE.test(mode)) {
      faults.push({ kind: "not-text", path: `${folderPath(folder)}/${path}` });
      continue;
    }
    let to: string;
    try {
      to = runbookPath(into, path);
    } catch {
      faults.push({ kind: "unknown-file", path: `${folderPath(folder)}/${path}` });
      continue;
    }
    bytes += Number(size) || 0;
    files.push({ to, object });
  }
  if (files.length > PLUGIN_FILE_CAP || bytes > PLUGIN_BYTES_CAP)
    faults.push({ kind: "too-large", path: folderPath(folder), limit: PLUGIN_BYTES_CAP });
  if (faults.length > 0) return { faults };
  await rm(into, { recursive: true, force: true });
  await mkdir(into, { recursive: true });
  for (const { to, object } of files) {
    await mkdir(dirname(to), { recursive: true });
    await writeGitBlob(repoDir, object, to);
  }
  return { written: true };
}

/** A project runbook checked whole: its manifest, its id its folder's name. */
export type CheckedProjectRunbook = RunbookManifest & { author: string; version: string };

/**
 * Checks a project runbook written out by `writeRunbookTree`, as an added
 * runbook is checked (`checkRunbookFiles`), with what a project's runbook
 * may not do on top: a key `PROJECT_RUNBOOK_REFUSED_KEYS` names, an id other
 * than its folder's name, or a `replaces` naming anything but a built-in.
 * Its author and version are its repository and commit, whatever it says.
 */
export async function checkProjectRunbook(
  dir: string,
  folder: string,
  identity: { author: string; version: string },
  builtins: readonly string[],
): Promise<{ manifest: CheckedProjectRunbook } | { faults: ProjectFileFault[]; error: string }> {
  const path = `${folderPath(folder)}/runbook.json`;
  const fault = (faults: ProjectFileFault[], error: string) => ({ faults, error });
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dir, "runbook.json"), "utf8"));
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT"
      ? // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
        fault([{ kind: "invalid", path, field: "(file)" }], `${path} is missing.`)
      : // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
        fault([{ kind: "not-json", path }], `${path} is not valid JSON.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
    return fault([{ kind: "invalid", path, field: "(file)" }], `${path} is not a JSON object.`);
  const refused = PROJECT_RUNBOOK_REFUSED_KEYS.filter((key) => Object.hasOwn(raw as object, key));
  if (refused.length > 0)
    return fault(
      refused.map((key) => ({ kind: "unknown-key", path, key })),
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      `${path} names ${refused.join(", ")}, which a project's runbook may not declare.`,
    );
  const named = { ...(raw as Record<string, unknown>), ...identity };
  const parsed = runbookManifestSchema.safeParse(named);
  if (!parsed.success)
    return fault(
      parsed.error.issues.flatMap((issue): ProjectFileFault[] =>
        issue.code === "unrecognized_keys"
          ? issue.keys.map((key) => ({ kind: "unknown-key", path, key }))
          : [{ kind: "invalid", path, field: issue.path.join(".") || "(file)" }],
      ),
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      `${path} has fields a runbook does not take.`,
    );
  if (parsed.data.id !== folder)
    return fault(
      [{ kind: "invalid", path, field: "id" }],
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      `${path} names the id ${parsed.data.id}, not its folder's name ${folder}.`,
    );
  if (parsed.data.replaces !== undefined && !builtins.includes(parsed.data.replaces))
    return fault(
      [{ kind: "invalid", path, field: "replaces" }],
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      `${path} replaces ${parsed.data.replaces}, which is not a built-in runbook.`,
    );
  const strays = await strayFiles(dir, parsed.data.panels ?? []);
  if (strays.length > 0)
    return fault(
      strays.map((stray) => ({ kind: "unknown-file", path: `${folderPath(folder)}/${stray}` })),
      // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
      `A runbook holds guidance, HTML parts and pictures only; ${strays[0]} is not one of those files.`,
    );
  try {
    return { manifest: checkRunbookFiles(dir, identity) };
  } catch (error) {
    return fault(
      [{ kind: "invalid", path, field: "(runbook)" }],
      error instanceof Error && error.name !== "ZodError"
        ? error.message
        : // i18n-exempt: an unreadable runbook's reason, as an added one's is shown (docs/runbooks.md)
          `${path} has fields a runbook does not take.`,
    );
  }
}

/** Files outside its panel folders a runbook may not hold, relative to its folder. */
async function strayFiles(dir: string, panels: readonly string[]): Promise<string[]> {
  const inPanel = (path: string) =>
    panels.some((panel) => {
      const clean = panel.replace(/^\.\//, "").replace(/\/+$/, "");
      return path === clean || path.startsWith(`${clean}/`);
    });
  const found: string[] = [];
  const walk = async (relative: string) => {
    for (const name of await readdir(join(dir, relative))) {
      const path = relative ? `${relative}/${name}` : name;
      const stat = await lstat(join(dir, path));
      if (stat.isDirectory()) await walk(path);
      else if (!inPanel(path) && !GUIDANCE_FILES.has(extname(name).toLowerCase())) found.push(path);
    }
  };
  await walk("");
  return found.sort();
}

/**
 * What changed in a runbook's folder between the version added and a newer
 * one, each file with its text Before and After where it is text and small
 * enough to show (`PROJECT_RUNBOOK_CHANGE_TEXT`).
 */
export async function runbookTreeChanges(
  repoDir: string,
  folder: string,
  before: string,
  after: string,
): Promise<NonNullable<ProjectRunbookView["waiting"]>["files"]> {
  const out = await git(repoDir, ["diff", "--name-status", "-z", "--no-renames", before, after], {
    trim: false,
  });
  const parts = out.split("\0");
  const files: NonNullable<ProjectRunbookView["waiting"]>["files"] = [];
  for (let at = 0; at + 1 < parts.length && files.length < PROJECT_RUNBOOK_CHANGED_FILES; at += 2) {
    const status = parts[at];
    const path = parts[at + 1];
    if (!status || !path) continue;
    const change = status === "A" ? "add" : status === "D" ? "remove" : "edit";
    const text = async (tree: string) => {
      const size = Number(
        await git(repoDir, ["cat-file", "-s", `${tree}:${path}`]).catch(() => "NaN"),
      );
      if (!(size <= PROJECT_RUNBOOK_CHANGE_TEXT)) return undefined;
      const body = await git(repoDir, ["cat-file", "blob", `${tree}:${path}`], { trim: false });
      return body.includes("\0") || body.includes("�") ? undefined : body;
    };
    const was = change === "add" ? undefined : await text(before);
    const now = change === "remove" ? undefined : await text(after);
    files.push({
      path: `${folderPath(folder)}/${path}`,
      change,
      ...(was !== undefined ? { before: was } : {}),
      ...(now !== undefined ? { after: now } : {}),
    });
  }
  return files;
}
