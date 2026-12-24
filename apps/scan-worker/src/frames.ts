/**
 * What `POST /v1/scans` answers with. A refusal made before the stream starts is
 * one JSON object `{ code }`; after that, one frame per line.
 */

export type RefusalCode =
  | "unauthorized"
  | "not_found"
  | "not_ready"
  | "bad_content_type"
  | "bad_caller"
  | "bad_wait"
  | "body_too_large"
  | "queue_full"
  | "caller_limit"
  | "shutting_down";

export type ErrorCode =
  | "queue_wait_expired"
  | "shutting_down"
  | "body_too_large"
  | "body_timeout"
  | "scan_failed";

export type ScanFrame =
  /** Repeated while the job waits, so that a caller who left is noticed. */
  | { type: "queued" }
  | { type: "started" }
  | { type: "done"; result: unknown }
  | { type: "error"; code: ErrorCode };

/** Sent with both 429 answers. */
export const RETRY_AFTER_SECONDS = 60;
