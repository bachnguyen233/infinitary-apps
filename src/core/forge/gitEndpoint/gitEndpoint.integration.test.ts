import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cleanGitEnv,
  type Exchange,
  type GitHttpHost,
  readAll,
  startGitHttpHost,
} from "../../../../tests/helpers/gitHttpHost";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import { gitOperationKey } from "../../hostEnv";
import { operationRefs } from "./appOperation";
import { type GitRouteHandle, openGitRoute } from "./openGitRoute";

/**
 * The app's git endpoint with real git and Git LFS (`docs/forge.md`, "Crew
 * git through the app"; the approved plan's "Every git operation, for the
 * builder"): each operation crews run, run twice from the same starting
 * state, once straight to a local host with the sign-in and once through
 * the endpoint with only the task's key. The host and git must see the same
 * bytes apart from the plan's four edits:
 *
 * 1. the key out and the sign-in in (the host sees the sign-in either way);
 * 2. the host as destination;
 * 3. a push's advertisement offers only the features the endpoint reads,
 *    and the endpoint reads the repository's default branch before a push;
 * 4. Git LFS batch replies' same-host links and headers.
 *
 * The host is `git http-backend` behind a local HTTP server that asks for a
 * sign-in the way GitHub does, standing where `git.example.test` stands.
 * The sign-in is made up.
 */

const HOST = "git.example.test";
const PERSON = "person";
const SIGN_IN = "gho_made_up_sign_in_for_the_endpoint_test";
const HELPER = join(__dirname, "../../../../resources/git-credential-infinitary");
const BASIC = `Basic ${Buffer.from(`${PERSON}:${SIGN_IN}`).toString("base64")}`;
const TASK = "task-1";
const OWNED = "inf/task-branch";

/** Headers that differ by connection or clock, never by what was said. */
const PER_CONNECTION = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "date",
]);

function said(headers: IncomingHttpHeaders): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => !PER_CONNECTION.has(name) && name !== "authorization",
    ),
  );
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A pass-through between git and what it reaches, keeping what git saw. */
async function recorder(): Promise<{
  origin: string;
  seen: Exchange[];
  setTarget: (origin: string) => void;
  server: Server;
}> {
  let target = "";
  const seen: Exchange[] = [];
  const server = createServer(async (req, res) => {
    const body = await readAll(req);
    const to = new URL(req.url ?? "/", target);
    const headers = { ...req.headers, host: to.host };
    delete headers.connection;
    const out = httpRequest(to, { method: req.method, headers });
    out.end(body);
    out.on("response", async (answer) => {
      const reply = await readAll(answer);
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        status: answer.statusCode ?? 0,
        replyHeaders: answer.headers,
        reply,
      });
      const replyHeaders = { ...answer.headers };
      delete replyHeaders["transfer-encoding"];
      delete replyHeaders.connection;
      replyHeaders["content-length"] = String(reply.length);
      res.writeHead(answer.statusCode ?? 502, replyHeaders);
      res.end(reply);
    });
  });
  server.keepAliveTimeout = 0;
  const origin = await listen(server);
  return { origin, seen, setTarget: (next) => (target = next), server };
}

let host: GitHttpHost;
let gitSide: Awaited<ReturnType<typeof recorder>>;
let route: GitRouteHandle;
let work: string;
let template: string;
const logs: string[] = [];
let owned: string[] = [OWNED];

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      "git",
      args,
      { cwd, env, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          code: error ? Number((error as { code?: number }).code ?? 1) : 0,
          stdout,
          stderr,
        }),
    );
    child.stdin?.end();
  });
}

function gitSync(args: string[], cwd: string, env: NodeJS.ProcessEnv = baseEnv(work)) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

/** A fixed author and clock, so two runs make the same objects. */
function baseEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...cleanGitEnv(),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Crew",
    GIT_AUTHOR_EMAIL: "crew@example.test",
    GIT_COMMITTER_NAME: "Crew",
    GIT_COMMITTER_EMAIL: "crew@example.test",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

/** A run's own folder: the host's repositories and git's home and work, copied from the template. */
function prepare(name: string, through: "direct" | "endpoint") {
  const dir = join(work, name, through);
  cpSync(template, dir, { recursive: true });
  const home = join(dir, "home");
  const config = [
    "[pack]\n\tthreads = 1\n",
    '[protocol "file"]\n\tallow = always\n',
    "[init]\n\tdefaultBranch = main\n",
    through === "direct"
      ? `[credential]\n\thelper = "!f() { test \\"$1\\" = get && echo username=${PERSON} && echo password=${SIGN_IN}; }; f"\n`
      : `[credential]\n\thelper = "!sh '${HELPER.replace(/\\/g, "/")}'"\n`,
  ].join("");
  writeFileSync(join(home, ".gitconfig"), config);
  const env = {
    ...baseEnv(home),
    ...(through === "endpoint" ? { INFINITARY_GIT_KEY: route.endpoint.taskKey(TASK) } : {}),
  };
  host.setRoot(join(dir, "host"));
  gitSide.setTarget(through === "direct" ? host.origin : route.endpoint.address);
  host.seen.length = 0;
  gitSide.seen.length = 0;
  const remote =
    through === "direct" ? `${gitSide.origin}/o/r.git` : `${gitSide.origin}/forge/${HOST}/o/r.git`;
  return { dir, home, env, remote, client: join(dir, "client") };
}

/** What one run left: what the host and git saw, and the run's own output. */
type Run = { host: Exchange[]; git: Exchange[]; out: string };

async function both(
  name: string,
  operation: (run: ReturnType<typeof prepare>) => Promise<string>,
): Promise<{ direct: Run; endpoint: Run }> {
  const runs: Partial<Record<"direct" | "endpoint", Run>> = {};
  for (const through of ["direct", "endpoint"] as const) {
    const run = prepare(name, through);
    const out = await operation(run);
    runs[through] = {
      host: [...host.seen].filter((exchange) => exchange.status !== 401),
      git: [...gitSide.seen].filter((exchange) => exchange.status !== 401),
      out: out.replaceAll(run.remote, "<remote>").replaceAll(run.dir, "<dir>"),
    };
  }
  return runs as { direct: Run; endpoint: Run };
}

/** The endpoint's own read of a repository's default branch before a push (edit 3). */
function endpointsOwnRead(exchange: Exchange): boolean {
  return exchange.headers["user-agent"] === "git/2 (Infinitary)";
}

/** A push advertisement's packets, the first ref line's features apart. */
function advertisement(reply: Buffer): { lines: string[]; features: string[] } {
  const lines: string[] = [];
  let features: string[] = [];
  for (let at = 0; at < reply.length; ) {
    const length = Number.parseInt(reply.subarray(at, at + 4).toString("ascii"), 16);
    if (length === 0) {
      lines.push("0000");
      at += 4;
      continue;
    }
    const text = reply.subarray(at + 4, at + length).toString("utf8");
    const nul = text.indexOf("\0");
    if (nul >= 0 && features.length === 0) {
      features = text
        .slice(nul + 1)
        .trim()
        .split(" ");
      lines.push(text.slice(0, nul));
    } else lines.push(text);
    at += length;
  }
  return { lines, features };
}

/**
 * The same bytes both ways, apart from the four edits: the host saw the
 * same requests (and the sign-in, both times), and git saw the same replies.
 */
function expectSameBytes({ direct, endpoint }: { direct: Run; endpoint: Run }) {
  const hostSaw = endpoint.host.filter((exchange) => !endpointsOwnRead(exchange));
  expect(hostSaw.map((e) => `${e.method} ${e.url}`)).toEqual(
    direct.host.map((e) => `${e.method} ${e.url}`),
  );
  for (const [index, exchange] of hostSaw.entries()) {
    const twin = direct.host[index] as Exchange;
    expect(exchange.headers.authorization).toBe(BASIC);
    expect(said(exchange.headers)).toEqual(said(twin.headers));
    expect(exchange.body.equals(twin.body), `${exchange.url}: request body`).toBe(true);
  }
  expect(endpoint.git.map((e) => `${e.method} ${e.url.replace(`/forge/${HOST}`, "")}`)).toEqual(
    direct.git.map((e) => `${e.method} ${e.url}`),
  );
  for (const [index, exchange] of endpoint.git.entries()) {
    const twin = direct.git[index] as Exchange;
    expect(exchange.status).toBe(twin.status);
    expect(said(exchange.headers)).toEqual(said(twin.headers));
    expect(exchange.body.equals(twin.body), `${exchange.url}: request body`).toBe(true);
    expect(said(exchange.replyHeaders)).toEqual(said(twin.replyHeaders));
    if (exchange.url.endsWith("?service=git-receive-pack")) {
      const routed = advertisement(exchange.reply);
      const straight = advertisement(twin.reply);
      expect(routed.lines).toEqual(straight.lines);
      expect(routed.features.every((word) => straight.features.includes(word))).toBe(true);
    } else expect(exchange.reply.equals(twin.reply), `${exchange.url}: reply`).toBe(true);
    expect(exchange.reply.includes(SIGN_IN)).toBe(false);
  }
  expect(endpoint.out).toBe(direct.out);
}

beforeAll(async () => {
  work = scratchDir("infinitary-git-endpoint-");
  host = await startGitHttpHost((authorization) => authorization === BASIC);
  gitSide = await recorder();
  route = await openGitRoute({
    dir: join(work, "endpoint"),
    helper: HELPER,
    packaged: true,
    signIns: {
      gitSignIn: async (asked) => (asked === HOST ? { user: PERSON, token: SIGN_IN } : undefined),
      routedGitHosts: () => [HOST],
      noteGit: (line) => logs.push(line),
      rejected: () => {},
    },
    resetHosts: () => [HOST],
    upstream: () => ({ origin: host.origin }),
  });
  route.attach({
    ownedBranches: () => owned,
    workingBranches: () => ["release"],
  });

  // The starting state every run copies: a host repository with main,
  // release, another task's branch and a submodule, and a clone of it.
  template = join(work, "template");
  const home = join(template, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, ".gitconfig"),
    "[init]\n\tdefaultBranch = main\n[pack]\n\tthreads = 1\n",
  );
  const env = baseEnv(home);
  const seed = join(work, "seed");
  for (const [name, files] of [
    ["sub", { "sub.txt": "the submodule\n" }],
    ["r", { "a.txt": "one\n", "big.bin": Buffer.alloc(300_000, 7) }],
  ] as const) {
    const repo = join(seed, name);
    mkdirSync(repo, { recursive: true });
    gitSync(["init", "-q"], repo, env);
    for (const [file, content] of Object.entries(files)) writeFileSync(join(repo, file), content);
    gitSync(["add", "."], repo, env);
    gitSync(["commit", "-qm", "first"], repo, env);
    for (let n = 2; n <= 4; n += 1) {
      writeFileSync(join(repo, "a.txt"), `${n}\n`);
      gitSync(["add", "."], repo, env);
      gitSync(["commit", "-qm", `change ${n}`], repo, env);
    }
    const bare = join(template, "host", "o", `${name}.git`);
    gitSync(["clone", "-q", "--bare", repo, bare], work, env);
    gitSync(["config", "uploadpack.allowFilter", "true"], bare, env);
    gitSync(["config", "uploadpack.allowAnySHA1InWant", "true"], bare, env);
    gitSync(["config", "receive.advertisePushOptions", "true"], bare, env);
    gitSync(["config", "pack.threads", "1"], bare, env);
    gitSync(["branch", "release", "main"], bare, env);
    gitSync(["branch", "someone-else", "main~1"], bare, env);
    gitSync(["branch", OWNED, "main~1"], bare, env);
  }
  // The superproject names its submodule relative to itself, so both runs carry the same .gitmodules.
  const r = join(seed, "r");
  gitSync(
    [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      join(template, "host", "o", "sub.git"),
      "sub",
    ],
    r,
    env,
  );
  gitSync(["config", "-f", ".gitmodules", "submodule.sub.url", "../sub.git"], r, env);
  gitSync(["add", "."], r, env);
  gitSync(["commit", "-qm", "the submodule"], r, env);
  gitSync(["push", "-q", join(template, "host", "o", "r.git"), "main"], r, env);
  gitSync(
    ["clone", "-q", join(template, "host", "o", "r.git"), join(template, "client")],
    work,
    env,
  );
  gitSync(["checkout", "-q", "-b", OWNED, "origin/main"], join(template, "client"), env);
  writeFileSync(join(template, "client", "a.txt"), "the task's change\n");
  gitSync(["commit", "-qam", "the task's change"], join(template, "client"), env);
}, 60_000);

afterAll(async () => {
  route?.close();
  await host?.close();
  await new Promise<void>((resolve) => gitSide?.server.close(() => resolve()));
});

beforeEach(() => {
  logs.length = 0;
  owned = [OWNED];
});

/** Points the template clone's origin at the run's remote. */
async function inClient(run: ReturnType<typeof prepare>, args: string[]) {
  await git(["remote", "set-url", "origin", run.remote], run.client, run.env);
  return git(args, run.client, run.env);
}

const FETCHES: { name: string; run: (r: ReturnType<typeof prepare>) => Promise<string> }[] = [
  {
    name: "clone",
    run: async (r) => (await git(["clone", "-q", r.remote, "c"], r.dir, r.env)).stderr,
  },
  {
    name: "shallow clone and deepen",
    run: async (r) => {
      const clone = await git(["clone", "-q", "--depth", "1", r.remote, "c"], r.dir, r.env);
      const deepen = await git(["fetch", "-q", "--deepen", "2"], join(r.dir, "c"), r.env);
      return clone.stderr + deepen.stderr + String(clone.code + deepen.code);
    },
  },
  {
    name: "partial clone with a later blob fetch",
    run: async (r) => {
      const clone = await git(
        ["clone", "-q", "--filter=blob:none", "--no-checkout", r.remote, "c"],
        r.dir,
        r.env,
      );
      const checkout = await git(["checkout", "-q", "main"], join(r.dir, "c"), r.env);
      return clone.stderr + checkout.stderr + String(clone.code + checkout.code);
    },
  },
  {
    name: "fetch in protocol v0",
    run: async (r) => (await inClient(r, ["-c", "protocol.version=0", "fetch", "origin"])).stderr,
  },
  {
    name: "fetch in protocol v2",
    run: async (r) => (await inClient(r, ["-c", "protocol.version=2", "fetch", "origin"])).stderr,
  },
  { name: "ls-remote", run: async (r) => (await inClient(r, ["ls-remote", "origin"])).stdout },
  {
    name: "pull --rebase",
    run: async (r) => {
      const pull = await inClient(r, ["pull", "-q", "--rebase", "origin", "main"]);
      return pull.stderr + String(pull.code);
    },
  },
  {
    name: "clone with a submodule",
    run: async (r) => {
      const clone = await git(["clone", "-q", "--recurse-submodules", r.remote, "c"], r.dir, r.env);
      return clone.stderr + String(clone.code);
    },
  },
];

describe("crew fetches through the endpoint", () => {
  it.each(FETCHES)("$name: the host and git see the same bytes", async ({ name, run }) => {
    const runs = await both(name, run);
    expect(runs.direct.host.length).toBeGreaterThan(0);
    expectSameBytes(runs);
  });
});

const PUSHES: { name: string; args: string[] }[] = [
  { name: "push a new branch", args: ["push", "origin", `${OWNED}:refs/heads/inf/task-new`] },
  { name: "push an update to its own branch", args: ["push", "origin", OWNED] },
  {
    name: "force with lease",
    args: ["push", "--force-with-lease", "origin", `+HEAD~1:refs/heads/${OWNED}`],
  },
  { name: "push options", args: ["push", "-o", "ci.skip", "origin", OWNED] },
  { name: "delete its own branch", args: ["push", "origin", "--delete", OWNED] },
];

describe("crew pushes of its own branches through the endpoint", () => {
  it.each(PUSHES)("$name: the host and git see the same bytes", async ({ name, args }) => {
    const runs = await both(name, async (r) => {
      const push = await inClient(r, args);
      const refs = await git(
        ["for-each-ref", "--format=%(refname) %(objectname)"],
        join(r.dir, "host", "o", "r.git"),
        r.env,
      );
      return `${push.code}\n${push.stderr}\n${refs.stdout}`;
    });
    expect(runs.direct.host.some((e) => e.url.endsWith("/git-receive-pack"))).toBe(true);
    expectSameBytes(runs);
  });

  it("lets a task update a branch it created through the endpoint, and no other task", async () => {
    const run = prepare("created here", "endpoint");
    owned = [];
    const made = await inClient(run, ["push", "origin", `${OWNED}:refs/heads/inf/made-here`]);
    expect(made.code).toBe(0);
    await git(["commit", "-q", "--allow-empty", "-m", "more"], run.client, run.env);
    const again = await inClient(run, ["push", "origin", `HEAD:refs/heads/inf/made-here`]);
    expect(again.code).toBe(0);
    const other = await git(
      ["push", "origin", "HEAD~1:refs/heads/inf/made-here", "--force"],
      run.client,
      {
        ...run.env,
        INFINITARY_GIT_KEY: route.endpoint.taskKey("task-2"),
      },
    );
    expect(other.stderr).toContain(
      "[remote rejected] HEAD~1 -> inf/made-here (refused: this task did not create or declare inf/made-here",
    );
  });
});

describe("pushes the endpoint refuses, per ref and before the host", () => {
  const cases = [
    {
      name: "the default branch",
      args: ["push", "origin", "HEAD:main"],
      rejected: [
        "[remote rejected] HEAD -> main (refused: main is the default branch; changes reach it through the merge card)",
      ],
    },
    {
      name: "a working branch",
      args: ["push", "origin", "HEAD:release"],
      rejected: [
        "[remote rejected] HEAD -> release (refused: release is a working branch; changes reach it through the merge card)",
      ],
    },
    {
      name: "a tag",
      args: ["push", "origin", "HEAD:refs/tags/v9"],
      rejected: [
        "[remote rejected] HEAD -> v9 (refused: a tag is made through a write the person approves, never a crewmate's push)",
      ],
    },
    {
      name: "another task's branch",
      args: ["push", "--force", "origin", "HEAD:someone-else"],
      rejected: [
        "[remote rejected] HEAD -> someone-else (refused: this task did not create or declare someone-else",
      ],
    },
    {
      name: "a multi-ref push with its own branch and main",
      args: ["push", "origin", OWNED, "HEAD:main"],
      rejected: [
        `[remote rejected] ${OWNED} -> ${OWNED} (not pushed: another ref in this push was refused)`,
        "[remote rejected] HEAD -> main (refused: main is the default branch",
      ],
    },
    {
      name: "an atomic push with its own branch and a tag",
      args: ["push", "--atomic", "origin", OWNED, "HEAD:refs/tags/v9"],
      rejected: [`[remote rejected] ${OWNED} -> ${OWNED}`, "[remote rejected] HEAD -> v9"],
    },
  ];
  it.each(cases)("$name", async ({ name, args, rejected }) => {
    const run = prepare(`refused ${name}`, "endpoint");
    const bare = join(run.dir, "host", "o", "r.git");
    const before = gitSync(["for-each-ref"], bare, run.env);
    const push = await inClient(run, args);
    expect(push.code).not.toBe(0);
    for (const line of rejected) expect(push.stderr).toContain(line);
    expect(host.seen.some((e) => e.url.endsWith("/git-receive-pack"))).toBe(false);
    expect(gitSync(["for-each-ref"], bare, run.env)).toBe(before);
    expect(logs.some((line) => line.startsWith("git endpoint: refused refs/"))).toBe(true);
    expect(logs.join("\n")).not.toContain(SIGN_IN);
  });
});

describe("the app's own git through the endpoint", () => {
  it("pushes the default branch with a key for that one push, which opens nothing after it", async () => {
    const run = prepare("app push", "endpoint");
    const args = ["push", "origin", "HEAD:main"];
    const key = gitOperationKey(operationRefs(args), "batch merge");
    expect(key).toBeDefined();
    const env = { ...run.env, ...key?.env };
    const keyText = readFileSync(String(key?.env.INFINITARY_GIT_KEY), "utf8").trim();
    const push = await inClient(run, args);
    expect(push.stderr).toContain("[remote rejected]");
    await git(["remote", "set-url", "origin", run.remote], run.client, env);
    const pushed = await git(args, run.client, env);
    expect(pushed.code).toBe(0);
    expect(gitSync(["rev-parse", "main"], join(run.dir, "host", "o", "r.git"), env)).toBe(
      gitSync(["rev-parse", "HEAD"], run.client, env),
    );
    key?.done();
    const after = await fetch(
      `${route.endpoint.address}/forge/${HOST}/o/r.git/info/refs?service=git-upload-pack`,
      {
        headers: {
          authorization: `Basic ${Buffer.from(`infinitary:${keyText}`).toString("base64")}`,
        },
      },
    );
    expect(after.status).toBe(403);
  });
});

describe("other paths on the host", () => {
  it("refuses an API path such as GitLab's, and the host never hears of it", async () => {
    prepare("api", "endpoint");
    const key = readFileSync(route.endpoint.taskKey(TASK), "utf8").trim();
    const answer = await fetch(`${route.endpoint.address}/forge/${HOST}/api/v4/user`, {
      headers: { authorization: `Basic ${Buffer.from(`infinitary:${key}`).toString("base64")}` },
    });
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain("passes only git's and Git LFS's own requests");
    expect(host.seen).toEqual([]);
  });
});

const hasLfs = (() => {
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore", env: cleanGitEnv() });
    return true;
  } catch {
    return false;
  }
})();

describe.runIf(hasLfs)("Git LFS through the endpoint", () => {
  it("pushes and pulls an LFS file, and no reply git-lfs sees holds the sign-in", async () => {
    host.lfsObjects.clear();
    const run = prepare("lfs", "endpoint");
    await git(["remote", "set-url", "origin", run.remote], run.client, run.env);
    for (const args of [
      ["lfs", "install"],
      ["lfs", "track", "*.psd"],
    ])
      expect((await git(args, run.client, run.env)).code).toBe(0);
    writeFileSync(join(run.client, "art.psd"), Buffer.alloc(50_000, 3));
    await git(["add", ".gitattributes", "art.psd"], run.client, run.env);
    await git(["commit", "-qm", "art"], run.client, run.env);
    const push = await git(["push", "origin", OWNED], run.client, run.env);
    expect(push.code, push.stderr).toBe(0);
    expect(host.lfsObjects.size).toBe(1);
    const batch = gitSide.seen.find((e) => e.url.endsWith("/info/lfs/objects/batch"));
    expect(batch?.reply.toString("utf8")).toContain(
      `${route.endpoint.address}/forge/${HOST}/.infinitary-lfs/`,
    );
    for (const exchange of gitSide.seen) {
      expect(exchange.reply.includes(SIGN_IN)).toBe(false);
      expect(exchange.reply.includes(BASIC.slice(6))).toBe(false);
    }
    const uploads = host.seen.filter((e) => e.url.startsWith("/lfs-objects/"));
    expect(uploads.map((e) => e.headers.authorization)).toEqual([BASIC]);

    const clone = await git(["clone", "-q", "--branch", OWNED, run.remote, "c"], run.dir, {
      ...run.env,
    });
    expect(clone.code, clone.stderr).toBe(0);
    expect(readFileSync(join(run.dir, "c", "art.psd")).equals(Buffer.alloc(50_000, 3))).toBe(true);
  });
});

describe("what a crew process can read", () => {
  it("finds only the task's key: git's credential fill for the endpoint gives the key, never the sign-in", async () => {
    const run = prepare("credential fill", "endpoint");
    const fill = await new Promise<string>((resolve) => {
      const child = execFile(
        "git",
        ["credential", "fill"],
        { env: run.env, cwd: run.dir },
        (_e, stdout) => resolve(stdout),
      );
      child.stdin?.end(`url=${route.endpoint.address}/forge/${HOST}/o/r.git\n\n`);
    });
    const key = readFileSync(route.endpoint.taskKey(TASK), "utf8").trim();
    expect(fill).toContain(`password=${key}`);
    expect(fill).not.toContain(SIGN_IN);
    expect(existsSync(route.endpoint.taskKey(TASK))).toBe(true);
    expect(readFileSync(route.endpoint.taskKey(TASK), "utf8")).not.toContain(SIGN_IN);
  });
});
