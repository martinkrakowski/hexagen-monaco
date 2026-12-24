import type { RepoReference } from "./clone";
import type { ProjectScanResponse } from "./types";
import type { ZipUnpackLimits } from "./zip-unpack";

/** What to scan: an uploaded archive, or a repository to clone first. */
export type ScanSource =
  | { kind: "zip"; bytes: Buffer; unpackLimits?: ZipUnpackLimits }
  | { kind: "repository"; reference: RepoReference };

/** Reported only for a repository, which has two steps worth waiting for. */
export type ScanProgressEvent =
  | { type: "stage-start"; stage: "clone" | "scan" }
  | { type: "chunk"; line: string; receivedBytes: number | null }
  | {
      type: "stage-complete";
      stage: "clone" | "scan";
      durationMs: number;
    };

export interface ScanFailure {
  code: "clone_failed" | "repo_too_large" | "timeout" | "scan_could_not_run";
  step: "workspace" | "clone" | "scan";
  /** For the server's log only: it can name server folders. */
  detail: string;
  /** Workspace setup only: a folder that could not be removed again. */
  orphanedAt?: string | null;
  rollbackReason?: string | null;
}

export type ArchiveRejection =
  | "zip-slip"
  | "invalid-zip"
  | "zip-too-large"
  | "duplicate-zip-entry";

export type ScanOutcome =
  /** `failure` is set when the scan could not run; `result` then says so too. */
  | { kind: "scanned"; result: ProjectScanResponse; failure?: ScanFailure }
  | { kind: "rejected"; reason: ArchiveRejection; message: string }
  /** The caller went away; there is nobody to answer. */
  | { kind: "cancelled" };

export interface ScanRunRequest {
  source: ScanSource;
  projectName: string;
  signal?: AbortSignal;
  onProgress?: (event: ScanProgressEvent) => void;
}

export interface ScanRunnerPort {
  run(request: ScanRunRequest): Promise<ScanOutcome>;
}
