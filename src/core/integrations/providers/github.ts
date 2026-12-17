import type { SignInKind } from "@shared/forgeKinds";
import type { ForgeSignInState } from "@shared/forges";
import { INTEGRATION_KIND_NAMES, INTEGRATIONS_SIGN_IN_HOST } from "@shared/integrations";
import { z } from "zod";
import type { GithubReadInput, GithubWriteInput } from "../../forge";
import { type ApiDialect, apiDialectAt } from "../../forge/api";
import { forgeSignInKey } from "../../forge/signIns";
import type { IntegrationActionSpec, IntegrationBinding } from "../binding";
import { forgeScope } from "../scopes";
import { GITHUB_RELEASE_EVENTS, lookForReleases, RELEASE_PUBLISHED } from "./githubReleases";
import { GITHUB_RUN_EVENTS, lookForRuns, type MovedRepositories } from "./githubRuns";

/**
 * GitHub as an integration (docs/integrations.md, "GitHub"): the app's own
 * github.com sign-in, made and kept by the forge (`ForgeSignIns`,
 * `docs/forge.md`), seen through the integrations seam. Its actions are
 * the gateway's two calls through that sign-in, behind the integration's
 * per-action approval owner. Project delivery keeps the forge's rules.
 */

export const GITHUB_ID = "github";

/** The gateway's calls through the github.com sign-in, whoever asks. */
export type GithubIntegrationGateway = {
  /** A task's read or write, through the github.com sign-in whatever its project is. */
  read: (taskId: string, input: GithubReadInput, through: "account") => Promise<string>;
  write: (taskId: string, input: GithubWriteInput, through: "account") => Promise<string>;
  /** The first mate's read: it has no task, so its calls count as the seat's own. */
  readAsSeat: (input: GithubReadInput) => Promise<string>;
  /**
   * The first mate's change, once the integration's approval let it run
   * (INF-1108): its calls count as the seat's own, under the same guards.
   */
  writeAsSeat: (input: GithubWriteInput) => Promise<string>;
  /**
   * A panel's read and change (docs/integrations.md, "Panels"): a panel is
   * no task and no seat, so its calls spend no allowance. Without them a
   * panel's call is refused.
   */
  readAsPanel?: (panel: string, input: GithubReadInput) => Promise<string>;
  writeAsPanel?: (panel: string, input: GithubWriteInput) => Promise<string>;
  /**
   * An Automation rule's look at GitHub's events (`readForLook`), which
   * throws when it cannot read; without it the binding tells no events.
   */
  readForLook?: (input: GithubReadInput) => Promise<string>;
};

export type GithubIntegrationOptions = {
  signIns: {
    stateOf: (host: string) => ForgeSignInState | undefined;
    loginOf: (host: string) => string | null;
    checkNow: (host: string) => Promise<void>;
    signOut: (host: string) => void;
    /** Whether the host's sign-in file is here, without reading its token. */
    present?: (host: string) => boolean;
  };
  gateway: GithubIntegrationGateway;
  now?: () => number;
};

const pathSchema = z.string().min(1).max(2048);

const ACTIONS: readonly IntegrationActionSpec[] = [
  {
    name: "read",
    label: "Read from GitHub",
    effect: "reads",
    description:
      "GET or HEAD one path of GitHub's REST API through the captain's GitHub sign-in, such as /user/repos?sort=updated&per_page=100 or /search/issues?q=...; it reaches whatever that sign-in may read. JSON only, no GraphQL; the answer's nextPath reads the next page.",
    input: z.strictObject({ path: pathSchema, method: z.enum(["GET", "HEAD"]).optional() }),
  },
  {
    name: "write",
    label: "Change something on GitHub",
    effect: "changes",
    description:
      "POST, PATCH, PUT or DELETE one path through the captain's GitHub sign-in; body is JSON text. The integration approval rule decides when it runs. Merges and default-branch moves are refused; they use the merge card.",
    input: z.strictObject({
      method: z.enum(["POST", "PATCH", "PUT", "DELETE"]),
      path: pathSchema,
      body: z
        .string()
        .max(256 * 1024)
        .optional(),
    }),
  },
];

/**
 * Each kind's own REST API in the actions' words, and whether its runs are
 * the events an Automation rule looks at: GitHub's runs API, which GitLab's
 * pipelines are not, nor Bitbucket's (`docs/integrations.md`, "Bitbucket").
 * A Bitbucket Data Center server speaks its own API, whose paths start with
 * `/rest/` after the server's address.
 */
const KIND_API: Record<
  ApiDialect,
  {
    description: (action: IntegrationActionSpec, label: string) => string;
    runEvents: boolean;
  } | null
> = {
  github: {
    description: (action, label) => action.description.replaceAll("GitHub", label),
    runEvents: true,
  },
  gitlab: {
    description: (action) =>
      restDescription(action, "GitLab", "/api/v4", "/projects?membership=true"),
    runEvents: false,
  },
  bitbucket: {
    description: (action) =>
      // i18n-exempt: the product's name
      restDescription(action, "Bitbucket Cloud", "/2.0", "/repositories/{workspace}?role=member"),
    runEvents: false,
  },
  "bitbucket-data-center": {
    description: (action) =>
      restDescription(
        action,
        // i18n-exempt: the product's name
        "Bitbucket Data Center",
        // i18n-exempt: served to the model in the action's description
        "the server's address, starting with /rest/",
        "/rest/api/latest/repos?permission=REPO_WRITE",
        "/rest/api/latest/dashboard/pull-requests",
      ),
    runEvents: false,
  },
};

function restDescription(
  action: IntegrationActionSpec,
  name: string,
  after: string,
  example: string,
  another = "/user",
): string {
  return action.name === "read"
    ? `GET or HEAD one relative ${name} REST API path (the part after ${after}), such as ${example} or ${another}. JSON only; nextPath reads the next page.`
    : `POST, PATCH, PUT or DELETE one relative ${name} REST API path, with body as JSON text. The integration approval rule decides when it runs. Merges and default-branch moves require the merge card.`;
}

export function githubIntegration(
  options: GithubIntegrationOptions,
  target: { host: string; id: string; name: string; label: string; kind: SignInKind } = {
    host: INTEGRATIONS_SIGN_IN_HOST,
    id: GITHUB_ID,
    name: INTEGRATION_KIND_NAMES.github,
    label: "GitHub",
    kind: "github",
  },
): IntegrationBinding {
  const { host, id, name, label, kind } = target;
  // A server running another product than the kind's public host (Bitbucket
  // Data Center) speaks its own REST API.
  const dialect = apiDialectAt(kind, host) ?? kind;
  const api = KIND_API[dialect];
  // Allow for this task covers adds and changes in one repository or project; removals and the project itself ask apart.
  const scope = api ? forgeScope(dialect) : undefined;
  const actions =
    api && scope
      ? ACTIONS.map((action) => ({
          ...action,
          scope,
          label: action.label.replaceAll("GitHub", label),
          description: api.description(action, label),
        }))
      : [];
  const readForLook = api?.runEvents ? options.gateway.readForLook : undefined;
  const moved: MovedRepositories = new Map();
  return {
    kind: "github",
    one: {
      // i18n-exempt: why the binding holds one connection, read by the contract test that keeps the several-accounts rule, never shown
      why: "The forge keeps one sign-in for each host, which every project's fetch, push and pull requests there use, so a second account needs a sign-in of its own for each project first.",
      until: "code-host-accounts",
    },
    identity: { id, name },
    connections: () => {
      const health = options.signIns.stateOf(host);
      if (health === undefined) return [];
      return [
        {
          id,
          forgeSignIn: forgeSignInKey(host),
          account: options.signIns.loginOf(host),
          health,
          actions,
          ...(readForLook ? { events: [...GITHUB_RUN_EVENTS, ...GITHUB_RELEASE_EVENTS] } : {}),
        },
      ];
    },
    ...(readForLook
      ? {
          look: (
            _id: string,
            event: string,
            cursor: string | null,
            filter?: Record<string, string>,
          ) =>
            event === RELEASE_PUBLISHED
              ? lookForReleases(readForLook, cursor, filter, (options.now ?? Date.now)(), moved)
              : lookForRuns(readForLook, event, cursor, filter, (options.now ?? Date.now)(), moved),
        }
      : {}),
    ...(options.signIns.present ? { saved: () => options.signIns.present?.(host) ?? false } : {}),
    check: () => options.signIns.checkNow(host),
    remove: () => options.signIns.signOut(host),
    call: async (_id, action, input, caller) => {
      if (!api) throw new Error(`${label} offers no actions yet.`);
      if (caller.kind === "panel") {
        const { readAsPanel, writeAsPanel } = options.gateway;
        if (!readAsPanel || !writeAsPanel) throw new Error("panels cannot reach GitHub here.");
        return {
          text:
            action === "read"
              ? await readAsPanel(caller.panel.key, input as GithubReadInput)
              : await writeAsPanel(caller.panel.key, input as GithubWriteInput),
        };
      }
      if (action === "read") {
        const read = input as GithubReadInput;
        return {
          text:
            caller.kind === "task"
              ? await options.gateway.read(caller.taskId, read, "account")
              : await options.gateway.readAsSeat(read),
        };
      }
      return {
        text:
          caller.kind === "task"
            ? await options.gateway.write(caller.taskId, input as GithubWriteInput, "account")
            : await options.gateway.writeAsSeat(input as GithubWriteInput),
      };
    },
  };
}
