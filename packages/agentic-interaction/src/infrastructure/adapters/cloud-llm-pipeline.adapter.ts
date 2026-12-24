import type { Result } from "@hexagen/shared";
import type {
  SendStructuredRequestPort,
  LLMRequest,
  LLMResponse,
} from "@hexagen/local-llm/client";
import { createLLMResponse } from "@hexagen/local-llm/client";
import type { DomainModelId } from "@hexagen/local-llm/client";
import type { Span } from "@opentelemetry/api";
import type { ResolvedProvider } from "../../domain/provider-config";
import { resolveFallbackChain } from "../../domain/provider-config";
import {
  isRetryable,
  type CloudLLMPipelineAdapterConfig,
  type ChatCompletionResponse,
} from "./cloud-llm-types";
import { streamStructuredRequest as streamStructuredRequestImpl } from "./cloud-llm-streaming";
import { reasoningBodyFieldFor } from "./cloud-llm-reasoning";
import { clampTemperatureFor } from "./cloud-llm-temperature";
import { ndjsonResponseFormatFor, unwrapNdjsonLines } from "./cloud-llm-ndjson";
import {
  failureOfResult,
  recordLlmUsage,
  withLlmSpan,
} from "../telemetry/llm-span";
import { LARGE_OUTPUT_STAGE_TIMEOUT_MS } from "../../application/use-cases/staged-generation/stage-timeout";

export type { CloudLLMPipelineAdapterConfig } from "./cloud-llm-types";

/**
 * Longest wait for the body of a response to a request without a signal, which
 * nothing else would end. Twice the longest stage limit: no stage waits that
 * long for a whole answer, so it only ends a response that has stopped.
 */
const BODY_TIMEOUT_WITHOUT_SIGNAL_MS = 2 * LARGE_OUTPUT_STAGE_TIMEOUT_MS;

/** One provider's answer. `tryNext` says to ask the next provider. */
interface ProviderAttempt {
  result: Result<LLMResponse>;
  tryNext?: boolean;
}

/**
 * A failure of this adapter. Its message is made of fixed text, the provider id
 * and the status only: what a provider answered, or a thrown message that may
 * quote it, is not passed on.
 */
function failure(
  message: string,
  details: { name?: string; statusCode?: number } = {},
): Result<LLMResponse> {
  return {
    success: false,
    error: Object.assign(new Error(message), details),
  };
}

function cancelled(): Result<LLMResponse> {
  return {
    success: false,
    error: new DOMException("The LLM request was cancelled", "AbortError"),
  };
}

export class CloudLLMPipelineAdapter implements SendStructuredRequestPort {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly config: CloudLLMPipelineAdapterConfig) {
    this.fetchFn = config.fetchFn ?? globalThis.fetch;
  }

  async sendRequest(request: LLMRequest): Promise<Result<LLMResponse>> {
    const primary = this.config.fallbackChain.primary;
    const model = request.preferredCloudModel ?? primary.model;
    return withLlmSpan(
      "llm.chat",
      {
        "llm.provider": primary.providerId,
        "llm.provider.primary": primary.providerId,
        "llm.system": primary.providerId,
        "llm.model_name": model,
        "gen_ai.system": primary.providerId,
        "gen_ai.request.model": model,
        "gen_ai.operation.name": "chat",
      },
      async (span) => this.dispatchWithFallback(span, request),
      // A failure returned as a value (every provider failed, or the single
      // response was an error Result) must mark the span ERROR, not OK.
      failureOfResult,
    );
  }

  /**
   * Walks the fallback chain inside the span: the first provider that answers
   * (success or a non-retryable status) ends the request. A retryable status, a
   * time-out before the headers and a failed call or response move to the next
   * provider; the last of these failures is returned when none is left. A
   * cancelled request ends at once and asks no further provider.
   */
  private async dispatchWithFallback(
    span: Span,
    request: LLMRequest,
  ): Promise<Result<LLMResponse>> {
    const providers = resolveFallbackChain(
      this.config.secretVault,
      this.config.fallbackChain,
    );
    if (providers.length === 0) {
      return {
        success: false,
        error: new Error(
          "No cloud LLM API keys configured. Set environment variables for at least one provider.",
        ),
      };
    }

    let last = failure("All cloud LLM providers failed");

    for (const provider of providers) {
      if (request.signal?.aborted) return cancelled();
      const { result, tryNext } = await this.callProvider(provider, request);
      if (!tryNext) {
        this.attributeToServedProvider(span, result, provider, request);
        return result;
      }
      last = result;
    }

    return last;
  }

  /**
   * Records a successful response's token counts and attributes the span
   * to the provider and model that actually answered — with a fallback
   * chain that is not necessarily the primary, which stays recorded as
   * `llm.provider.primary`. `callProvider` reports the serving pair through
   * the response's metadata. An error Result is not attributed: it is
   * returned unchanged.
   */
  private attributeToServedProvider(
    span: Span,
    response: Result<LLMResponse>,
    provider: ResolvedProvider,
    request: LLMRequest,
  ): void {
    if (!response.success) {
      return;
    }
    if (response.value.usage) {
      recordLlmUsage(span, {
        prompt_tokens: response.value.usage.promptTokens,
        completion_tokens: response.value.usage.completionTokens,
        total_tokens: response.value.usage.totalTokens,
      });
    }
    const meta = (response.value.metadata ?? {}) as {
      provider?: string;
      model?: string;
    };
    const servedProvider = meta.provider ?? provider.providerId;
    const servedModel =
      meta.model ?? request.preferredCloudModel ?? provider.model;
    span.setAttributes({
      "llm.provider": servedProvider,
      "llm.system": servedProvider,
      "llm.model_name": servedModel,
      "gen_ai.system": servedProvider,
      "gen_ai.request.model": servedModel,
    });
  }

  async *streamStructuredRequest(
    request: LLMRequest,
  ): AsyncGenerator<Result<string>> {
    yield* streamStructuredRequestImpl(this.config, this.fetchFn, request);
  }

  private async callProvider(
    provider: ResolvedProvider,
    request: LLMRequest,
  ): Promise<ProviderAttempt> {
    const messages = request.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const model = request.preferredCloudModel ?? provider.model;
    const ndjsonResponseFormat = ndjsonResponseFormatFor(provider, request);
    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: clampTemperatureFor(
        provider,
        request.temperature ?? provider.temperature ?? 0.4,
      ),
      max_tokens: request.maxTokens ?? provider.maxTokens ?? 4096,
      ...reasoningBodyFieldFor(provider),
      ...ndjsonResponseFormat,
    };

    // Ends the request, its response included.
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    const { signal } = request;
    signal?.addEventListener("abort", abort);
    // The provider's own time limit covers the wait for the headers, not the
    // body: a large answer may take minutes to read.
    let timeout = setTimeout(abort, provider.timeoutMs ?? 60000);
    const from = `provider ${provider.providerId}`;
    let status: number | undefined;
    let bodyLimitReached = false;

    try {
      const httpResponse = await this.fetchFn(
        `${provider.baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${provider.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: abortController.signal,
        },
      );

      clearTimeout(timeout);
      status = httpResponse.status;

      if (!httpResponse.ok) {
        // Release the connection without reading what the provider wrote.
        httpResponse.body?.cancel().catch(() => {});
        return {
          result: failure(`LLM API error: ${status} (${from})`, {
            statusCode: status,
          }),
          tryNext: isRetryable(status),
        };
      }

      if (!signal) {
        timeout = setTimeout(() => {
          bodyLimitReached = true;
          abort();
        }, BODY_TIMEOUT_WITHOUT_SIGNAL_MS);
      }
      const data = (await httpResponse.json()) as ChatCompletionResponse;
      const rawContent = data.choices?.[0]?.message?.content ?? "";
      // When this request enforced the NDJSON-lines schema, convert the
      // returned JSON array back to NDJSON text so the stages' line-oriented
      // parsers work unchanged; on shape mismatch fall back to the raw
      // content (the stage retry loop must see what the model actually said).
      const content =
        "response_format" in ndjsonResponseFormat
          ? (unwrapNdjsonLines(rawContent) ?? rawContent)
          : rawContent;
      const finishReason = data.choices?.[0]?.finish_reason ?? "stop";

      // Prefer the model echoed by the provider over the one requested —
      // the two differ when the endpoint aliases or rewrites model names.
      const servedModel =
        typeof data.model === "string" && data.model ? data.model : model;
      // Observability side-channel: a throwing caller callback must not
      // fail a valid provider response (the outer catch rethrows).
      try {
        request.onModelResolved?.({
          provider: provider.providerId,
          model: servedModel,
        });
      } catch {
        // Ignore callback errors.
      }

      const modelId = model as unknown as DomainModelId;
      const response = createLLMResponse(
        modelId,
        content,
        finishReason as LLMResponse["finishReason"],
        {
          usage: data.usage
            ? {
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens,
              }
            : undefined,
          metadata: {
            provider: provider.providerId,
            model: servedModel,
          },
        },
      );

      return { result: { success: true, value: response } };
    } catch (error) {
      if (signal?.aborted) return { result: cancelled() };
      const answer = status === undefined ? "no response" : `status ${status}`;
      if (abortController.signal.aborted) {
        // Only a time limit is left. A body that reached the upper limit is one
        // the provider had taken up, so it is not sent to another one. The
        // provider's own limit moves on, also when headers still came after it.
        return {
          result: failure(`LLM request timed out (${from}, ${answer})`),
          tryNext: !bodyLimitReached,
        };
      }
      const name = error instanceof Error ? error.name : "Error";
      let what = "LLM request failed";
      if (status !== undefined) {
        what =
          name === "SyntaxError"
            ? "LLM response could not be parsed as JSON"
            : "LLM response could not be read";
      }
      return {
        result: failure(`${what} (${from}, ${answer})`, { name }),
        tryNext: true,
      };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
}
