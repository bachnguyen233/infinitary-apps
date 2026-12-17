/**
 * The app's own pushes through the endpoint (`docs/forge.md`, "Crew git
 * through the app"): each gets a key for that one operation, which opens
 * nothing once the command ends and moves only the refs that push names.
 * Crew processes can write the hooks and settings of the repositories the
 * app's git runs in, so the app's git holds no sign-in either; every other
 * command fetches with the key every child carries (`gitRouteEnv`).
 */

/** Options of `git push` that take the next argument as their value. */
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/** The command `args` runs, past the `-c` settings and `-C` folder before it. */
export function gitCommandOf(args: readonly string[]): { command: string | undefined; at: number } {
  let at = 0;
  while (args[at] === "-c" || args[at] === "-C") at += 2;
  return { command: args[at], at };
}

/**
 * What one push of the app's git may move: the refs it names, or what git
 * chooses for a push that names no ref of its own (git's default);
 * undefined for every command that is not a push.
 */
export function operationRefs(args: readonly string[]): ReadonlySet<string> | "any" | undefined {
  const { command, at } = gitCommandOf(args);
  if (command !== "push") return undefined;
  const positional: string[] = [];
  let deleting = false;
  for (let index = at + 1; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === "--") {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (PUSH_VALUE_OPTIONS.has(arg)) {
      index += 1;
      continue;
    }
    if (arg === "-d" || arg === "--delete") deleting = true;
    if (arg.startsWith("-")) continue;
    positional.push(arg);
  }
  const refspecs = positional.slice(1);
  if (refspecs.length === 0) return "any";
  const refs = new Set<string>();
  for (const spec of refspecs) {
    const plain = spec.replace(/^\+/, "");
    const colon = plain.lastIndexOf(":");
    const destination = deleting ? plain : colon >= 0 ? plain.slice(colon + 1) : plain;
    // HEAD names whatever branch is checked out where git runs.
    if (destination === "HEAD" || destination === "") return "any";
    if (destination.startsWith("refs/")) refs.add(destination);
    else {
      // A short name: git reads it as the branch or tag of that name.
      refs.add(`refs/heads/${destination}`);
      refs.add(`refs/tags/${destination}`);
    }
  }
  return refs;
}
