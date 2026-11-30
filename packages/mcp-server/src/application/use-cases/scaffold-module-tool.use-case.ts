import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import {
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";
import type {
  ScaffoldModuleInput,
  ScaffoldModuleOutput,
  ScaffoldModuleToolPort,
} from "../ports/in/scaffold-module-tool.port.js";

export type {
  ScaffoldModuleInput,
  ScaffoldModuleOutput,
} from "../ports/in/scaffold-module-tool.port.js";

export class ScaffoldModuleToolUseCase implements ScaffoldModuleToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(input: ScaffoldModuleInput): Promise<ScaffoldModuleOutput> {
    assertSafeProposalIdentifier(input.name, "name");

    if (input.dry_run ?? false) {
      return {
        dryRun: true,
        message: `Dry-run successful. Module ${input.name} can be scaffolded in ${input.layer}.`,
        filesCreated: [],
        registeredInManifest: false,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "scaffold-module",
      input,
    };
    const tx = this.transactionManager.begin(
      `mcp:scaffold-module:${input.name}`,
      {
        [PENDING_MANIFEST_MUTATION_KEY]: mutation,
      },
    );

    return {
      dryRun: false,
      message: `Proposed scaffold of module ${input.name}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
      filesCreated: [],
      registeredInManifest: false,
      pendingApproval: true,
      transactionId: tx.id,
    };
  }
}
