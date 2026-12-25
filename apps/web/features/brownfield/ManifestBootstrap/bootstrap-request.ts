/**
 * The pure half of "Create manifest.yaml": what `POST /api/projects/bootstrap`
 * can answer, turned into the file or into finished copy.
 *
 * The request body needs no mapping step. `ManifestRatificationPayload` is the
 * route's body by construction (see `toRatificationPayload`), and
 * `bootstrap-request.test.ts` posts it to the real route handler, so a field
 * renamed on either side fails a test rather than a user.
 *
 * No React, no fetch. The type import is erased, so nothing of the route —
 * which spawns a subprocess — reaches the client bundle.
 */
import type { ProjectBootstrapResponse } from "../../../app/api/projects/bootstrap/route";

export const BOOTSTRAP_ENDPOINT = "/api/projects/bootstrap";

/** Where the file belongs in the user's repository, as the route names it. */
export const MANIFEST_FILE_PATH = ".architecture/manifest.yaml";

/** The name the browser saves it under. */
export const MANIFEST_FILE_NAME = "manifest.yaml";

/** Finished copy for a request that produced no file. */
export interface BootstrapFailure {
  readonly title: string;
  readonly detail: string;
  readonly hint: string;
}

const ANSWERS_KEPT = "The answers you confirmed are still here.";

/**
 * The manifest's text out of a 200 body, or `null` when it is not there.
 *
 * Only `manifest.yaml` is taken. The route also returns the empty baseline that
 * bootstrap writes; offering that next to a findings review the user has just
 * completed would hand them a file without their decisions in it.
 */
export function readManifestFile(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const files = (body as Partial<ProjectBootstrapResponse>).files;
  if (!Array.isArray(files)) return null;
  for (const file of files as readonly unknown[]) {
    if (typeof file !== "object" || file === null) continue;
    const { path, contents } = file as { path?: unknown; contents?: unknown };
    if (
      path === MANIFEST_FILE_PATH &&
      typeof contents === "string" &&
      contents.trim() !== ""
    ) {
      return contents;
    }
  }
  return null;
}

function bodyField(body: unknown, name: "kind" | "reason"): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  return (body as Record<string, unknown>)[name];
}

function retryHint(retryAfter: string | null): string {
  const seconds = Number(retryAfter);
  return `${
    Number.isFinite(seconds) && seconds > 0
      ? `Try again in about ${Math.ceil(seconds)} seconds.`
      : "Wait a moment and try again."
  } ${ANSWERS_KEPT}`;
}

function serverMessage(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const message = (body as { error?: unknown }).error;
  return typeof message === "string" && message.trim() !== ""
    ? message.trim()
    : null;
}

/**
 * Every status the route, or the guards in front of it, can answer with.
 *
 * The route's own sentence is shown where it is one (400, 413, 5xx). The 401
 * and 403 bodies come from the shared guards and carry a code such as
 * `unauthorized` in `error`, so those two are worded here.
 */
export function describeBootstrapFailure(
  status: number,
  body: unknown,
  retryAfter: string | null,
): BootstrapFailure {
  const message = serverMessage(body);

  if (status === 400) {
    return {
      title: "The server did not accept these answers",
      detail: message ?? "The request was rejected as invalid.",
      hint: `Nothing was written. ${ANSWERS_KEPT}`,
    };
  }
  if (status === 401) {
    return {
      title: "Your session has ended",
      detail: "The server needs you to be signed in to create the file.",
      hint: `Sign in again in another tab, then try again here. ${ANSWERS_KEPT}`,
    };
  }
  if (status === 403) {
    return {
      title: "The request was not accepted from this page",
      detail:
        "The server could not confirm that the request came from this site.",
      hint: `Try again. If it repeats, check that this page is open at the app's own address. ${ANSWERS_KEPT}`,
    };
  }
  if (status === 413) {
    return {
      title: "The manifest answers are too large",
      detail: message ?? "The request exceeded the server's size limit.",
      hint: `Run hexagen bootstrap in your repository instead; it has no such limit. ${ANSWERS_KEPT}`,
    };
  }
  if (status === 429) {
    if (bodyField(body, "kind") === "bootstrap") {
      return {
        title: "The daily limit for manifests is reached",
        detail: message ?? "The daily limit resets at midnight UTC.",
        hint: `Try again after the limit resets. ${ANSWERS_KEPT}`,
      };
    }
    if (bodyField(body, "reason") === "busy") {
      return {
        title:
          "The server is already creating as many manifests as it will at once",
        detail: message ?? "Every place for a new manifest is in use.",
        hint: retryHint(retryAfter),
      };
    }
    return {
      title: "Too many requests in a short time",
      detail: "The server creates a limited number of manifests per minute.",
      hint: retryHint(retryAfter),
    };
  }
  if (status === 503 && bodyField(body, "reason") === "quota-unavailable") {
    return {
      title: "The daily limit could not be checked",
      detail: message ?? "The server could not check the daily limit.",
      hint: `Try again later. ${ANSWERS_KEPT}`,
    };
  }
  if (status === 503) {
    return {
      title: "This server cannot create the manifest",
      detail: message ?? "The hexagen CLI is not available on this server.",
      hint: `Trying again rarely helps here. ${ANSWERS_KEPT}`,
    };
  }
  if (status >= 500) {
    return {
      title: "The manifest could not be created",
      detail: message ?? "The server failed while writing the file.",
      hint: `Nothing was kept on the server. Try again in a moment. ${ANSWERS_KEPT}`,
    };
  }
  return {
    title: "The manifest could not be created",
    detail: message ?? `The server responded with HTTP ${status}.`,
    hint: `Try again. ${ANSWERS_KEPT}`,
  };
}

/** A thrown fetch: no status and no body, so nothing to quote. */
export const UNREACHABLE_FAILURE: BootstrapFailure = {
  title: "Could not reach the server",
  detail: "The request failed before the server answered.",
  hint: `Check your connection and try again. ${ANSWERS_KEPT}`,
};

/**
 * How long the page waits. The route gives itself 30 seconds and answers 504
 * when the CLI runs out of its share, so this only ends a wait nobody will
 * answer: a dropped connection or a stalled proxy.
 */
export const BOOTSTRAP_CLIENT_TIMEOUT_MS = 45_000;

/** The page stopped waiting. */
export const NO_ANSWER_FAILURE: BootstrapFailure = {
  title: "The server did not answer in time",
  detail: `The page waited ${BOOTSTRAP_CLIENT_TIMEOUT_MS / 1_000} seconds and stopped the request.`,
  hint: `Check your connection and try again. ${ANSWERS_KEPT}`,
};

/** A 200 whose body holds no manifest. */
export const UNEXPECTED_RESPONSE_FAILURE: BootstrapFailure = {
  title: "The server returned an unexpected response",
  detail: "The request succeeded, but the reply held no manifest.yaml.",
  hint: `Try again. If it repeats, this page and the server are out of step; reload the page after noting your answers.`,
};
