import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  PENDING_MANIFEST_MUTATION_KEY,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  RemovePortInput,
  RemovePortOutput,
  RemovePortToolPort,
} from "../ports/in/remove-port-tool.port.js";
import type { ManifestWritePort } from "../ports/out/manifest-write.port.js";
import {
  assertPlainObject,
  requireOptionalBoolean,
  requirePortDirection,
  requireString,
} from "./removal-input-guards.js";
import {
  assertContextName,
  assertPendingProposalCapacity,
  assertSafeProposalIdentifier,
} from "../proposal-guards.js";

export class RemovePortToolUseCase implements RemovePortToolPort {
  constructor(
    private readonly transactionManager: TransactionManagerPort,
    private readonly manifestWritePort?: ManifestWritePort,
  ) {}

  async execute(input: RemovePortInput): Promise<RemovePortOutput> {
    assertPlainObject(input);
    const context_name = requireString(input, "context_name", [
      "context_name",
      "port_name",
    ]);
    const port_name = requireString(input, "port_name", [
      "context_name",
      "port_name",
    ]);
    const direction = requirePortDirection(input, "direction");
    const dry_run = requireOptionalBoolean(input, "dry_run");
    assertContextName(context_name, "context_name");
    assertSafeProposalIdentifier(port_name, "port_name");

    if (dry_run === true) {
      // Dry-run runs the same manifest checks the accept path would run,
      // read-only: it never begins a transaction or writes.
      if (
        !this.manifestWritePort ||
        typeof this.manifestWritePort.validateRemovePort !== "function"
      ) {
        throw new Error(
          "Dry-run check could not be run: ManifestWritePort.validateRemovePort is not available.",
        );
      }
      const check = await this.manifestWritePort.validateRemovePort({
        contextName: context_name,
        portName: port_name,
        // Same mapping as applyRemovePort (pending-manifest-mutation.ts).
        direction: direction === "inbound" ? "in" : "out",
      });
      if (!check.success) {
        throw check.error;
      }
      if (!check.value.valid) {
        throw new Error(check.value.errors.join("; ") || "Dry-run refused.");
      }
      // An undeclared port is a valid no-op at accept (removed: false), so
      // dry-run says so instead of claiming a removal would happen.
      if (check.value.wouldRemove === false) {
        return {
          dryRun: true,
          removed: false,
          message: `Dry-run: port ${port_name} is not declared in ${context_name}.`,
        };
      }
      return {
        dryRun: true,
        removed: false,
        message: `Dry-run successful. Port ${port_name} can be removed from ${context_name}.`,
      };
    }

    assertPendingProposalCapacity(this.transactionManager);

    const mutation: PendingManifestMutation = {
      kind: "remove-port",
      input: { context_name, port_name, direction },
    };
    const tx = this.transactionManager.begin(
      `mcp:remove-port:${context_name}/${port_name}`,
      { [PENDING_MANIFEST_MUTATION_KEY]: mutation },
    );

    return {
      dryRun: false,
      removed: false,
      pendingApproval: true,
      transactionId: tx.id,
      message: `Proposed removal of port ${port_name}. Accept via hexagen_accept_transaction (${tx.id}) to write the manifest.`,
    };
  }
}
