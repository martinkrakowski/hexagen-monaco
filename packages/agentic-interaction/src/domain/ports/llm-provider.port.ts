import type { Result } from "@hexagen/shared";

/** What a client is told when a model call ran out of time. */
export const PROVIDER_TIMEOUT_MESSAGE =
  "The model provider did not respond in time";

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMCompletionRequest {
  model: string;
  messages: LLMMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  /** Ends the call, and the connection to the provider, when it aborts. */
  signal?: AbortSignal;
}

export interface LLMCompletionResponse {
  id: string;
  model: string;
  choices: Array<{
    message: LLMMessage;
    finishReason: string;
  }>;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface LLMProviderPort {
  complete(
    request: LLMCompletionRequest,
  ): Promise<Result<LLMCompletionResponse>>;
  streamComplete(request: LLMCompletionRequest): AsyncGenerator<Result<string>>;
}
