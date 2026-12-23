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
  contextInputRefusal,
} from "../proposal-guards.js";

export class CreateContextToolUseCase implements CreateContextToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(input: CreateContextInput): Promise<CreateContextOutput> {
    const refusal = contextInputRefusal(input.type, input.name);
    if (refusal) {
      throw new Error(refusal);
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
