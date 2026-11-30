import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  CreatePortInput,
  CreatePortOutput,
  CreatePortToolPort,
} from "../ports/in/create-port-tool.port.js";
import {
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";

export class CreatePortToolUseCase implements CreatePortToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(input: CreatePortInput): Promise<CreatePortOutput> {
    assertSafeProposalIdentifier(input.domain_name, "domain_name");
    assertSafeProposalIdentifier(input.port_name, "port_name");

    if (input.dry_run ?? false) {
      return {
        dryRun: true,
        message: `Dry-run successful. Port ${input.port_name} can be created in ${input.domain_name}.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "create-port",
      input,
    };
    const tx = this.transactionManager.begin(
      `mcp:create-port:${input.domain_name}/${input.port_name}`,
      { [PENDING_MANIFEST_MUTATION_KEY]: mutation },
    );

    return {
      dryRun: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed port ${input.port_name}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
