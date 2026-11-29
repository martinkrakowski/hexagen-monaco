import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  RemoveContextInput,
  RemoveContextOutput,
  RemoveContextToolPort,
} from "../ports/in/remove-context-tool.port.js";
import {
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";

export class RemoveContextToolUseCase implements RemoveContextToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(input: RemoveContextInput): Promise<RemoveContextOutput> {
    assertSafeProposalIdentifier(input.context_name, "context_name");

    if (input.dry_run ?? false) {
      return {
        dryRun: true,
        removed: false,
        message: `Dry-run successful. Context ${input.context_name} can be removed.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "remove-context",
      input,
    };
    const tx = this.transactionManager.begin(
      `mcp:remove-context:${input.context_name}`,
      { [PENDING_MANIFEST_MUTATION_KEY]: mutation },
    );

    return {
      dryRun: false,
      removed: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed removal of context ${input.context_name}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
