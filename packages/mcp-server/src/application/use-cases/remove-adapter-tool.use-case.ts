import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  RemoveAdapterInput,
  RemoveAdapterOutput,
  RemoveAdapterToolPort,
} from "../ports/in/remove-adapter-tool.port.js";
import type { ManifestWritePort } from "../ports/out/manifest-write.port.js";
import {
  assertPlainObject,
  requireOptionalBoolean,
  requireString,
} from "./removal-input-guards.js";
import {
  assertContextName,
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";

export class RemoveAdapterToolUseCase implements RemoveAdapterToolPort {
  constructor(
    private readonly transactionManager: TransactionManagerPort,
    private readonly manifestWritePort?: ManifestWritePort,
  ) {}

  async execute(input: RemoveAdapterInput): Promise<RemoveAdapterOutput> {
    assertPlainObject(input);
    const context_name = requireString(input, "context_name", [
      "context_name",
      "adapter_name",
      "port_name",
    ]);
    const adapter_name = requireString(input, "adapter_name", [
      "context_name",
      "adapter_name",
      "port_name",
    ]);
    const port_name = requireString(input, "port_name", [
      "context_name",
      "adapter_name",
      "port_name",
    ]);
    assertContextName(context_name, "context_name");
    assertSafeProposalIdentifier(adapter_name, "adapter_name");
    assertSafeProposalIdentifier(port_name, "port_name");
    const dry_run = requireOptionalBoolean(input, "dry_run");

    if (dry_run === true) {
      // Dry-run runs the same manifest checks the accept path would run,
      // read-only: it never begins a transaction or writes.
      if (
        !this.manifestWritePort ||
        typeof this.manifestWritePort.validateRemoveAdapter !== "function"
      ) {
        throw new Error(
          "Dry-run check could not be run: ManifestWritePort.validateRemoveAdapter is not available.",
        );
      }
      const check = await this.manifestWritePort.validateRemoveAdapter({
        contextName: context_name,
        adapterName: adapter_name,
        portName: port_name,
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
        message: `Dry-run successful. Adapter ${adapter_name} can be removed from ${context_name}.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "remove-adapter",
      input: { context_name, adapter_name, port_name },
    };
    const tx = this.transactionManager.begin(
      `mcp:remove-adapter:${context_name}/${adapter_name}`,
      { [PENDING_MANIFEST_MUTATION_KEY]: mutation },
    );

    return {
      dryRun: false,
      removed: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed removal of adapter ${adapter_name}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
