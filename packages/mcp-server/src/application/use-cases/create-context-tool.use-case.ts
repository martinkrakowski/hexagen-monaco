import { BOUNDED_CONTEXT_TYPES } from "@hexagen/shared";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  CreateContextInput,
  CreateContextOutput,
  CreateContextToolPort,
} from "../ports/in/create-context-tool.port.js";
import {
  assertPendingProposalCapacity,
  validateContextName,
} from "../proposal-guards.js";

export class CreateContextToolUseCase implements CreateContextToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(input: CreateContextInput): Promise<CreateContextOutput> {
    if (
      !input.type ||
      !(BOUNDED_CONTEXT_TYPES as readonly string[]).includes(input.type)
    ) {
      throw new Error(
        `type must be one of: ${BOUNDED_CONTEXT_TYPES.join(", ")}`,
      );
    }

    const nameValidation = validateContextName(input.name);
    if (!nameValidation.valid) {
      throw new Error(nameValidation.errors.join("; "));
    }

    if (input.dry_run ?? false) {
      return {
        dryRun: true,
        registered: false,
        alreadyExisted: false,
        message: `Dry-run successful. Context '${input.name}' can be created as ${input.type}.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "create-context",
      input,
    };
    const tx = this.transactionManager.begin(
      `mcp:create-context:${input.name}`,
      {
        [PENDING_MANIFEST_MUTATION_KEY]: mutation,
      },
    );

    return {
      dryRun: false,
      registered: false,
      alreadyExisted: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed context '${input.name}'. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
