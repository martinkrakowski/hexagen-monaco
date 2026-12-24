import type { AdapterGenerationResponse } from "../out/manifest-generation-orchestration.port.js";

/**
 * Inbound (driving) port per ADR-0048: the use case implements this contract
 * and the MCP tool adapter calls it. Nothing in `infrastructure/` implements it.
 *
 * The driven collaborator is `ManifestGenerationOrchestrationPort` — constructor-injected
 * into the use case and implemented by the OpenAI adapter. That contract stays
 * outbound and is not re-declared here. The output type aliases the outbound
 * response because this tool forwards it 1:1; the input is declared on this
 * side so the inbound contract does not extend the outbound request.
 */
export interface GenerateAdaptersInput {
  contextName: string;
  portNames: string[];
  maxRetries?: number;
  signal?: AbortSignal;
}

export type GenerateAdaptersOutput = AdapterGenerationResponse;

export interface GenerateAdaptersToolPort {
  execute(input: GenerateAdaptersInput): Promise<GenerateAdaptersOutput>;
}
