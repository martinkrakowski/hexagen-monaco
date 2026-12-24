/** One scan. It gets the archive and nothing about who asked for it. */
export interface ScanJobRequest {
  archive: Buffer;
  /** Aborted when the caller leaves or the service stops. */
  signal: AbortSignal;
}

export interface ScanJob {
  /** The largest archive the job takes; a larger body is not read. */
  readonly maxBodyBytes: number;
  /** Resolves with a JSON value once the job's own work has ended. */
  run(request: ScanJobRequest): Promise<unknown>;
}
