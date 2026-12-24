import type { LLMClientPort } from "../../domain/ports/out/llm-client.port";
import { LLMRouter } from "./router/llm-router";

/**
 * The project's shared LLM client, routed to the primary provider chosen at
 * install time. Constructing it only reads the environment; nothing is sent
 * until a call is made.
 */
export const llmClient: LLMClientPort = new LLMRouter("{primary_provider}");
