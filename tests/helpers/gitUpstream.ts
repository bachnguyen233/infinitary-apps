import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gitOperationKey, hostEnv } from "../../src/core/hostEnv";

/**
 * The sign-ins the app's git endpoint in this process adds to one real
 * `git ls-remote` of `url`, as a host standing in for every host receives
 * them (`INFINITARY_GIT_UPSTREAM_URL`, read off a packaged app only;
 * docs/forge.md, "Crew git through the app"). The stand-in asks every
 * request to sign in, as GitHub asks of a private repository, so each
 * answer is `user:secret` as git's Basic header carries it.
 */
export async function signInsGitSends(url: string): Promise<string[]> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth) seen.push(Buffer.from(auth.replace(/^Basic /, ""), "base64").toString("utf8"));
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="stand-in"' });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const before = process.env.INFINITARY_GIT_UPSTREAM_URL;
  process.env.INFINITARY_GIT_UPSTREAM_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const key = gitOperationKey(new Set(), "a journey's read");
  try {
    await new Promise<void>((resolve) => {
      const child = execFile(
        "git",
        ["ls-remote", url],
        { env: { ...hostEnv(), ...key?.env }, timeout: 20_000 },
        () => resolve(),
      );
      child.stdin?.end();
    });
  } finally {
    key?.done();
    if (before === undefined) delete process.env.INFINITARY_GIT_UPSTREAM_URL;
    else process.env.INFINITARY_GIT_UPSTREAM_URL = before;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  return seen;
}
