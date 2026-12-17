import { join } from "node:path";
import { settingFrom } from "@shared/envSettings";
import { forgeOf } from "@shared/forge";
import { clearGitRoute, configureGitRoute } from "../../hostEnv";
import type { ForgeSignIns } from "../signIns";
import { GitEndpoint, type GitEndpointOptions, type GitSignIn } from "./gitEndpoint";
import type { KeyOwner } from "./keys";

/**
 * The sign-in that serves this key's owner on this host: the one function
 * the endpoint asks (`docs/forge.md`, "Crew git through the app"). Today a
 * host has one sign-in on each computer, so every owner gets it; a task
 * served by one of several sign-ins on a host changes only this function.
 */
export function signInServing(
  signIns: Pick<GitSignInSource, "gitSignIn">,
  _owner: KeyOwner,
  host: string,
): Promise<GitSignIn | undefined> {
  return signIns.gitSignIn(host);
}

/**
 * Whether a project's origin is this repository on this host, as the
 * endpoint names it (`owner/name`, with or without `.git`).
 */
export function isRepository(
  origin: string | undefined,
  host: string,
  repository: string,
): boolean {
  const parsed = forgeOf(origin);
  if (parsed.host !== host.toLowerCase() || !("owner" in parsed)) return false;
  const named = repository
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .toLowerCase();
  return `${parsed.owner}/${parsed.name}`.toLowerCase() === named;
}

/** What the endpoint reads of a computer's own sign-ins: the home's `ForgeSignIns`, or a computer's held ones. */
export type GitSignInSource = Pick<
  ForgeSignIns,
  "gitSignIn" | "routedGitHosts" | "noteGit" | "rejected"
>;

export type GitRouteHandle = {
  endpoint: GitEndpoint;
  /** What the endpoint reads of the app's tasks and projects, once the stack that holds them is built. */
  attach: (reads: {
    ownedBranches: (taskId: string) => readonly string[] | Promise<readonly string[]>;
    workingBranches?: (
      host: string,
      repository: string,
    ) => readonly string[] | Promise<readonly string[]>;
  }) => void;
  /** Closes the endpoint, deleting its keys, and sets its route aside. */
  close: () => void;
};

/**
 * Opens a computer's git endpoint over its own sign-ins and points every
 * child it starts at it (`configureGitRoute`): the home and each computer
 * that runs work call this one function, each over its own store.
 */
export async function openGitRoute(options: {
  /** The endpoint's folder: its keys (emptied at each open) and the branches tasks created. */
  dir: string;
  /** The shipped credential helper (`resources/git-credential-infinitary`). */
  helper: string;
  signIns: GitSignInSource;
  /** The hosts whose own credential helpers are set aside on this computer. */
  resetHosts: () => readonly string[];
  /**
   * Whether it runs from a packaged app. Off one, `INFINITARY_GIT_UPSTREAM_URL`
   * stands in for every host's own address in development and end-to-end
   * runs, read at each request, as the GitHub API's override is
   * (`githubApiBaseUrl`); a packaged app reaches only the host itself.
   */
  packaged: boolean;
  upstream?: GitEndpointOptions["upstream"];
}): Promise<GitRouteHandle> {
  let reads: Parameters<GitRouteHandle["attach"]>[0] = { ownedBranches: () => [] };
  const { signIns } = options;
  const endpoint = await GitEndpoint.open({
    keysDir: join(options.dir, "keys"),
    createdFile: join(options.dir, "created.json"),
    hosts: () => signIns.routedGitHosts(options.resetHosts()),
    signInFor: (owner, host) => signInServing(signIns, owner, host),
    ownedBranches: (taskId) => reads.ownedBranches(taskId),
    workingBranches: (host, repository) => reads.workingBranches?.(host, repository) ?? [],
    log: (line) => signIns.noteGit(line),
    onRejected: (host) => signIns.rejected(host),
    upstream: options.upstream ?? ((host) => standInUpstream(options.packaged, host)),
  });
  configureGitRoute({
    endpoint: endpoint.address,
    helper: options.helper,
    hosts: () => signIns.routedGitHosts(options.resetHosts()),
    resetHosts: options.resetHosts,
    taskKey: (taskId) => endpoint.taskKey(taskId),
    fetchKey: () => endpoint.fetchKey(),
    operationKey: (refs, operation) => endpoint.operationKey(refs, operation),
  });
  return {
    endpoint,
    attach: (next) => {
      reads = next;
    },
    close: () => {
      clearGitRoute(endpoint.address);
      endpoint.close();
    },
  };
}

function standInUpstream(packaged: boolean, host: string): { origin: string } {
  const standIn = packaged ? undefined : settingFrom(process.env, "GIT_UPSTREAM_URL")?.trim();
  return { origin: standIn || `https://${host}` };
}
