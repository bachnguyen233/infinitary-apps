/**
 * Edit 4 (`docs/forge.md`, "Crew git through the app"): a Git LFS batch
 * reply's transfer links. A link on the code host itself comes back through
 * the endpoint, and the headers the host gave for it are kept by the
 * endpoint, replaced in the reply by the task's own key: GitLab's batch
 * reply carries a project LFS token there, or else the request's own
 * Authorization header (`authorization_header` in its
 * `lfs_api_controller.rb`), which is the person's sign-in once the endpoint
 * added it. A link to separate storage passes on as the host gave it.
 */

export type IssuedLink = { href: string; header: Record<string, string> };

type Action = { href?: unknown; header?: unknown; [key: string]: unknown };

function sameHost(href: string, host: string): boolean {
  try {
    return new URL(href).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The batch reply with each same-host action rewritten: `issue` keeps the
 * host's link and headers and answers the endpoint's link for it, and
 * `keyHeader` is the header that link then carries. Throws on a reply that
 * is not a batch reply.
 */
export function rewriteBatchReply(
  body: unknown,
  host: string,
  issue: (link: IssuedLink) => string,
  keyHeader: Record<string, string>,
): unknown {
  if (!body || typeof body !== "object" || !Array.isArray((body as { objects?: unknown }).objects))
    throw new Error("not a Git LFS batch reply");
  const reply = body as { objects: unknown[] };
  for (const object of reply.objects) {
    const actions = (object as { actions?: unknown } | null)?.actions;
    if (!actions || typeof actions !== "object") continue;
    for (const action of Object.values(actions as Record<string, Action>)) {
      if (!action || typeof action.href !== "string" || !sameHost(action.href, host)) continue;
      const header: Record<string, string> = {};
      if (action.header && typeof action.header === "object")
        for (const [name, value] of Object.entries(action.header as Record<string, unknown>))
          if (typeof value === "string") header[name] = value;
      action.href = issue({ href: action.href, header });
      action.header = { ...keyHeader };
    }
  }
  return reply;
}

/** Every form the sign-in could take in a reply: the token, and Basic encodings of it. */
export function signInForms(user: string, token: string): string[] {
  const forms = [
    token,
    Buffer.from(`${user}:${token}`).toString("base64"),
    Buffer.from(token).toString("base64"),
  ];
  return forms.filter((form) => form.length >= 8);
}

/** Whether `text` holds the sign-in in any of its forms. */
export function holdsSignIn(text: string, forms: readonly string[]): boolean {
  return forms.some((form) => text.includes(form));
}
