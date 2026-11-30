import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  RemoveDependencyInput,
  RemoveDependencyOutput,
  RemoveDependencyToolPort,
} from "../ports/in/remove-dependency-tool.port.js";
import type { ManifestWritePort } from "../ports/out/manifest-write.port.js";
import {
  assertPlainObject,
  requireOptionalBoolean,
  requireString,
} from "./removal-input-guards.js";
import {
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";

export class RemoveDependencyToolUseCase implements RemoveDependencyToolPort {
  constructor(
    private readonly transactionManager: TransactionManagerPort,
    private readonly manifestWritePort?: ManifestWritePort,
  ) {}

  async execute(input: RemoveDependencyInput): Promise<RemoveDependencyOutput> {
    assertPlainObject(input);
    const source_module = requireString(input, "source_module", [
      "source_module",
      "target_module",
    ]);
    const target_module = requireString(input, "target_module", [
      "source_module",
      "target_module",
    ]);
    assertSafeProposalIdentifier(source_module, "source_module");
    assertSafeProposalIdentifier(target_module, "target_module");
    const dry_run = requireOptionalBoolean(input, "dry_run");

    if (dry_run === true) {
      // Dry-run runs the same manifest checks the accept path would run,
      // read-only: it never begins a transaction or writes.
      if (
        !this.manifestWritePort ||
        typeof this.manifestWritePort.validateRemoveDependency !== "function"
      ) {
        throw new Error(
          "Dry-run check could not be run: ManifestWritePort.validateRemoveDependency is not available.",
        );
      }
      const check = await this.manifestWritePort.validateRemoveDependency({
        sourceModule: source_module,
        targetModule: target_module,
      });
      if (!check.success) {
        throw check.error;
      }
      if (!check.value.valid) {
        throw new Error(check.value.errors.join("; ") || "Dry-run refused.");
      }
      return {
        dryRun: true,
        removed: false,
        message: `Dry-run successful. Dependency ${source_module} -> ${target_module} can be removed.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "remove-dependency",
      input: { source_module, target_module },
    };
    const tx = this.transactionManager.begin(
      `mcp:remove-dependency:${source_module}->${target_module}`,
      { [PENDING_MANIFEST_MUTATION_KEY]: mutation },
    );

    return {
      dryRun: false,
      removed: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed removal of dependency ${source_module} -> ${target_module}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
