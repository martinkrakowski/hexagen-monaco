import type { Result } from "@hexagen/shared";
import type { ByokError } from "../../../domain/errors/byok-error.vo.js";
import type { ByokProvider } from "../../../domain/value-objects/provider.vo.js";

export interface ProviderProxyRequest {
  rawKey: string;
  provider: ByokProvider;
  payload: Record<string, unknown>;
}

export interface ProviderProxyResponse {
  data: Record<string, unknown>;
  statusCode: number;
}

export interface ProviderStreamProxyRequest {
  rawKey: string;
  provider: ByokProvider;
  payload: Record<string, unknown>;
  /** The caller's; when it fires, the call to the provider ends. */
  signal?: AbortSignal;
}

export interface ProviderProxyPort {
  proxy(
    request: ProviderProxyRequest,
  ): Promise<Result<ProviderProxyResponse, ByokError>>;

  /**
   * The stream holds the web chat's `chunk`, `error` and `done` events. `done`
   * carries `cut` when the answer stopped at its limit or at a content filter.
   */
  streamProxy(
    request: ProviderStreamProxyRequest,
  ): Promise<Result<ReadableStream<Uint8Array>, ByokError>>;
}
