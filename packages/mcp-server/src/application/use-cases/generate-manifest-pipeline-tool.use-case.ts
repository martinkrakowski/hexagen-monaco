import {
  BOUNDED_CONTEXT_TYPES,
  type BoundedContextType,
} from "@hexagen/shared";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import type {
  GenerateManifestPipelineInput,
  GenerateManifestPipelineOutput,
  GenerateManifestPipelineToolPort,
} from "../ports/in/generate-manifest-pipeline-tool.port.js";
import type { ManifestContextReadPort } from "../ports/out/manifest-context-read.port.js";
import type { ManifestGenerationOrchestrationPort } from "../ports/out/manifest-generation-orchestration.port.js";
import { validateContextName } from "../proposal-guards.js";
import { CreateContextToolUseCase } from "./create-context-tool.use-case.js";

const NOTHING_WRITTEN =
  "Nothing is written until you accept each transaction with a Grant.";

export class GenerateManifestPipelineToolUseCase implements GenerateManifestPipelineToolPort {
  private readonly createContext: CreateContextToolUseCase;

  constructor(
    private readonly port: ManifestGenerationOrchestrationPort,
    private readonly transactionManager: TransactionManagerPort,
    private readonly contextReadPort: ManifestContextReadPort,
  ) {
    this.createContext = new CreateContextToolUseCase(transactionManager);
  }

  async execute(
    input: GenerateManifestPipelineInput,
  ): Promise<GenerateManifestPipelineOutput> {
    if (!input.description.trim()) {
      throw new Error("description is required");
    }

    const { contexts, ...draft } = await this.port.generateManifestPipeline({
      description: input.description,
      maxRetries: input.maxRetries,
      dryRun: input.dryRun,
      signal: input.signal,
    });

    const transactions: Array<{ id: string; context: string }> = [];
    const notProposed: Array<{ context: string; reason: string }> = [];

    if (draft.dryRun || draft.diagnostics.length > 0) {
      return { ...draft, transactions, notProposed, message: NOTHING_WRITTEN };
    }

    const existing = await this.contextReadPort.listContextNames();
    if (!existing.success) {
      throw existing.error;
    }
    const known = new Set(existing.value);

    try {
      for (const ctx of contexts) {
        if (known.has(ctx.name)) {
          notProposed.push({
            context: ctx.name,
            reason: "context already exists",
          });
          continue;
        }
        const refusal = refusalFor(ctx);
        if (refusal) {
          notProposed.push({ context: ctx.name, reason: refusal });
          continue;
        }
        const proposal = await this.createContext.execute({
          name: ctx.name,
          type: ctx.type as BoundedContextType,
        });
        known.add(ctx.name);
        if (proposal.transactionId) {
          transactions.push({ id: proposal.transactionId, context: ctx.name });
        }
      }
    } catch (error) {
      for (const tx of transactions) {
        this.transactionManager.rollback(
          tx.id,
          "Rejected: a proposal from the same pipeline run failed",
        );
      }
      throw error;
    }

    return { ...draft, transactions, notProposed, message: NOTHING_WRITTEN };
  }
}

/** The checks of create-context on the context's own name and type. */
function refusalFor(ctx: { name: string; type?: string }): string | null {
  if (
    !ctx.type ||
    !(BOUNDED_CONTEXT_TYPES as readonly string[]).includes(ctx.type)
  ) {
    return `type must be one of: ${BOUNDED_CONTEXT_TYPES.join(", ")}`;
  }
  const validation = validateContextName(ctx.name);
  return validation.valid ? null : validation.errors.join("; ");
}
