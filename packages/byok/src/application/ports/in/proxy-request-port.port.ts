import type { Result } from "@hexagen/shared";
import type { ByokError, ByokProvider } from "../../../domain/index.js";

export interface ProxyRequestInput {
  readonly provider: ByokProvider;
  readonly payload: Record<string, unknown>;
  readonly userId: string;
  /** Cancels a streamed call. */
  readonly signal?: AbortSignal;
}

export interface ProxyRequestOutput {
  readonly data: Record<string, unknown>;
}

export interface ProxyStreamResult {
  readonly stream: ReadableStream<Uint8Array>;
}

export interface ProxyRequestPort {
  execute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyRequestOutput, ByokError>>;

  streamExecute(
    input: ProxyRequestInput,
  ): Promise<Result<ProxyStreamResult, ByokError>>;
}
