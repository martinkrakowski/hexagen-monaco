/**
 * The GitHub OAuth scopes this app asks for, and when.
 *
 * Sign-in asks for identity only. Repository access is asked for when the user
 * starts a publish or a push, through the same provider with a wider `scope`
 * parameter (see `ExternalIntegrationContext.signIn`).
 */
export const SIGN_IN_SCOPE = "read:user user:email";

/**
 * `repo` creates the repository and writes commits; `workflow` lets the
 * published tree contain `.github/workflows/*` (ADR-0046).
 */
export const PUBLISH_SCOPE = `${SIGN_IN_SCOPE} repo workflow`;

/**
 * Whether the scopes GitHub granted allow publishing.
 *
 * `undefined` means the session was created before the granted scopes were
 * recorded. Those sessions were authorized for publishing, so they pass here
 * and GitHub has the last word. A new sign-in always records a string.
 *
 * Only `repo` is required. A grant without `workflow` can still publish: the
 * exporter leaves the workflow files out with a warning, and the push route
 * refuses them with `workflow_scope_required` (ADR-0046, decision 1).
 *
 * GitHub answers with a comma-separated list, OAuth in general with spaces.
 */
export function canPublishWith(grantedScope: string | undefined): boolean {
  if (grantedScope === undefined) return true;
  return grantedScope.split(/[\s,]+/).includes("repo");
}

/**
 * The body (HTTP 403) a publish route answers with when the session has no
 * repository access. The message is shown to the user as it is, and must not
 * contain a status code in parentheses (ADR-0046, copy constraint).
 */
export const PUBLISH_ACCESS_REQUIRED = {
  error:
    "Publishing needs access to your GitHub repositories. Allow access, then try again.",
  code: "publish_access_required",
} as const;
