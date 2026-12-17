import { browserShellMessages } from "../browserScript";
import type { Scenario } from "../mockProvider";
import { calledTool, providerMessages } from "../providerRequest";

/**
 * A crewmate whose brief carries this marker reads what its own shell holds
 * for git (`docs/forge.md`, "Crew git through the app") into `out`: its
 * whole environment, its key file, where git sends a github.com address,
 * what git's credential fill gives for the endpoint and for github.com
 * itself, and then pushes a branch of its own to `repository` (`REPOSITORY`
 * on github.com unless named), fetches its `main` and pushes one commit on
 * top of it to `main`. It reports once the file is written.
 */
export const CREW_GIT_ROUTE_MARKER = "read how this shell reaches github";
export const CREW_GIT_ROUTE_REPORT = "The shell's git readings are written";
export const REPOSITORY = "https://github.com/octo/journey.git";

function readings(out: string, repository: string): string {
  const quoted = `'${out.replace(/'/g, "'\\''")}'`;
  return [
    `url=${repository}`,
    "{",
    'echo "== env"; env',
    'echo "== key"; cat "$INFINITARY_GIT_KEY"',
    'echo "== routed"; git ls-remote --get-url "$url"',
    `echo "== fill"; printf 'url=%s\\n\\n' "$(git ls-remote --get-url "$url")" | git credential fill`,
    `echo "== host fill"; printf 'url=%s\\n\\n' "$url" | git credential fill`,
    'echo "== ls-remote"; git ls-remote "$url"',
    'echo "== push own"; git push "$url" HEAD:refs/heads/inf/journey-push',
    // Git reads the endpoint's ref list first, and over a commit it has not
    // fetched it rejects the push itself before sending it; a commit on top of
    // the host's main reaches the endpoint's rule.
    'echo "== fetch main"; git fetch "$url" main',
    'next=$(git -c user.name=Crew -c user.email=crew@localhost commit-tree -p FETCH_HEAD -m "on top of main" "FETCH_HEAD^{tree}")',
    'echo "== push main"; git push "$url" "$next":refs/heads/main',
    'echo "== end"',
    `} > ${quoted} 2>&1; echo readings written`,
  ].join("\n");
}

export function crewGitRoute(out: string, repository = REPOSITORY): Scenario {
  return () =>
    ({ body, isFirstmate, wantsStream, latestUserTail }) => {
      if (isFirstmate || !wantsStream) return undefined;
      const messages = providerMessages(body);
      const assignment = messages.findLastIndex(
        (message) => message.role === "user" && message.text.includes(CREW_GIT_ROUTE_MARKER),
      );
      if (assignment < 0) return undefined;
      if (latestUserTail.includes(CREW_GIT_ROUTE_REPORT) || calledTool(body, "report")) {
        return { text: "done" };
      }
      // A command past the Pi shell's limit answers with its job's receipt
      // first; its output comes as the job's exit wake (INF-1141's rule).
      const { readings: seen, pending } = browserShellMessages(messages);
      if (pending) return { text: "" };
      const result = seen
        .slice(assignment + 1)
        .findLast((message) => message.role === "tool")?.text;
      if (result === undefined)
        return { calls: [{ name: "bash", args: { command: readings(out, repository) } }] };
      return { calls: [{ name: "report", args: { text: `${CREW_GIT_ROUTE_REPORT}.` } }] };
    };
}
