import type { RepositoryLink } from "@hexagen/external-integration";

// The body carries a whole project. The largest the repository's templates and
// capstone fixtures produce (15 contexts, every add-on that can be combined) is
// about 0.76 MB, 617 files, paths of up to 82 characters. The byte limit stays
// under the 10 MB at which Next.js cuts off a body that passed middleware.

/** Largest request body `/api/push/github` accepts. */
export const MAX_PUSH_REQUEST_BYTES = 8 * 1024 * 1024;
/** Most files in one push, and the longest path, in characters. */
export const MAX_PUSH_FILES = 5_000;
export const MAX_PUSH_PATH_CHARS = 512;
/** Pushes one signed-in user may make per minute. */
export const MAX_PUSHES_PER_MINUTE = 20;

type Refused = { ok: false; error: string };

const refuse = (error: string): Refused => ({ ok: false, error });

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOptionalString = (value: unknown) =>
  value === undefined || typeof value === "string";

/** `projectId`, which may be left out. */
export function readProjectId(
  body: Record<string, unknown>,
): { ok: true; projectId: string | null | undefined } | Refused {
  const { projectId } = body;
  return projectId === null || isOptionalString(projectId)
    ? { ok: true, projectId: projectId as string | null | undefined }
    : refuse("projectId must be a string");
}

// Whether GitHub accepts the names and paths is checked by the writer.
const isRepositoryLink = (value: unknown): value is RepositoryLink =>
  isObject(value) &&
  typeof value.owner === "string" &&
  value.owner !== "" &&
  typeof value.repo === "string" &&
  value.repo !== "" &&
  isOptionalString(value.branch) &&
  isOptionalString(value.defaultBranch) &&
  (value.lastCommitSha === null || isOptionalString(value.lastCommitSha)) &&
  isOptionalString(value.htmlUrl);

/** The fields that are sent on to GitHub. */
export function readPushFields(body: Record<string, unknown>):
  | {
      ok: true;
      githubLink: RepositoryLink;
      files: Record<string, string>;
      message: string | undefined;
    }
  | Refused {
  const { githubLink, files, message } = body;
  if (
    !isRepositoryLink(githubLink) ||
    !isObject(files) ||
    !Object.values(files).every((content) => typeof content === "string")
  ) {
    return refuse("Missing githubLink or files (Record<string,string>)");
  }
  const paths = Object.keys(files);
  if (paths.length > MAX_PUSH_FILES) {
    return refuse(`Too many files (at most ${MAX_PUSH_FILES})`);
  }
  if (paths.some((path) => path.length > MAX_PUSH_PATH_CHARS)) {
    return refuse(
      `File path is too long (at most ${MAX_PUSH_PATH_CHARS} characters)`,
    );
  }
  if (!isOptionalString(message)) return refuse("message must be a string");
  return {
    ok: true,
    githubLink,
    files: files as Record<string, string>,
    message: message as string | undefined,
  };
}
