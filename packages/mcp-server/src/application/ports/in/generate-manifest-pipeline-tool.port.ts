import type { PipelineGenerationResponse } from "../out/manifest-generation-orchestration.port.js";

/**
 * Inbound (driving) port per ADR-0048: the use case implements this contract
 * and the MCP tool adapter calls it. Nothing in `infrastructure/` implements it.
 *
 * The driven collaborator is `ManifestGenerationOrchestrationPort` — constructor-injected
 * into the use case and implemented by the OpenAI adapter. That contract stays
 * outbound and is not re-declared here. The output extends the outbound
 * response with the proposed transactions; the input is declared on this
 * side so the inbound contract does not extend the outbound request.
 */
export interface GenerateManifestPipelineInput {
  description: string;
  maxRetries?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
}

/**
 * The draft and its diagnostics, plus one proposed transaction per new
 * context. Nothing is written until each transaction is accepted with a Grant.
 */
export interface GenerateManifestPipelineOutput extends Omit<
  PipelineGenerationResponse,
  "contexts"
> {
  transactions: Array<{ id: string; context: string }>;
  notProposed: Array<{ context: string; reason: string }>;
  message: string;
}

export interface GenerateManifestPipelineToolPort {
  execute(
    input: GenerateManifestPipelineInput,
  ): Promise<GenerateManifestPipelineOutput>;
}
