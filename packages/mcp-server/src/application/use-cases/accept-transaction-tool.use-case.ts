import type { EventBusPort } from "@hexagen/messaging";
import type { Result } from "@hexagen/shared";
import type {
  Transaction,
  TransactionManagerPort,
} from "@hexagen/transaction-system";
import {
  checkGrantMode,
  checkGrantWindow,
  checkMutationAgainstGrant,
  deriveMutationRef,
  type Grant,
  type GrantCheck,
} from "../kernel/grant.js";
import {
  checkGrantProvenance,
  UNRECORDED_REFUSAL_NOTE,
  type ProvenanceCheck,
} from "../kernel/grant-verification.js";
import type { HaltReason } from "../kernel/trace.js";
import {
  applyPendingManifestMutation,
  PendingMutationRefusedError,
  readPendingMutationStatus,
  type AppliedMutation,
  type PendingManifestMutation,
} from "../pending-manifest-mutation.js";
import type {
  AcceptTransactionToolInput,
  AcceptTransactionToolPort,
  AcceptTransactionToolResult,
} from "../ports/in/accept-transaction-tool.port.js";
import type { GrantSignaturePort } from "../ports/out/grant-signature.port.js";
import type { ManifestWritePort } from "../ports/out/manifest-write.port.js";
import type { ScaffoldingPort } from "../ports/out/scaffolding.port.js";
import type { TraceWritePort } from "../ports/out/trace-write.port.js";

/** Whether the trace took a line for this call. */
interface TraceOutcome {
  readonly recorded: boolean;
}

function refusalMessage(
  reason: string,
  trace: Result<TraceOutcome, Error>,
): string {
  if (!trace.success) {
    return `${reason}; additionally, trace evidence write failed: ${trace.error.message}`;
  }
  return trace.value.recorded
    ? reason
    : `${reason} (${UNRECORDED_REFUSAL_NOTE})`;
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "committed" || status === "rolled_back" || status === "failed"
  );
}

/**
 * AcceptTransactionToolUseCase — apply a pending manifest mutation, then
 * mark the transaction committed.
 *
 * Mutation tools no longer write the manifest themselves. Accept is the only
 * path that calls ManifestWritePort / ScaffoldingPort for those seven tools.
 *
 * This is also the Grant enforcement choke point (docs/kernel/GRANT.md
 * "Enforcement point"): before any write port is touched, the caller-
 * supplied Grant is verified against the trusted signing key (a grant this
 * repo never issued is never trusted, whatever fields it claims), then
 * checked for mode, expiry/revocation, and — when the transaction carries a
 * pending mutation — the mutation's tool, context, and write path(s).
 * Every accept, grant-deny, or failure appends one Trace evidence line
 * (docs/kernel/TRACE.md) via `TraceWritePort`.
 */
export class AcceptTransactionToolUseCase implements AcceptTransactionToolPort {
  constructor(
    private readonly transactionManager: TransactionManagerPort,
    private readonly manifestWritePort: ManifestWritePort,
    private readonly scaffoldingPort: ScaffoldingPort,
    private readonly eventBusPort: EventBusPort,
    private readonly traceWritePort: TraceWritePort,
    private readonly grantSignaturePort: GrantSignaturePort,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute(
    input: AcceptTransactionToolInput,
  ): Promise<Result<AcceptTransactionToolResult>> {
    let tx: Transaction | null = null;
    let pending: PendingManifestMutation | null = null;
    // Until the grant is verified, no line names it.
    let provenance: ProvenanceCheck = {
      allowed: false,
      record: "signature not verified",
      code: "grant_denied",
      reason: "Grant was not verified",
    };

    try {
      tx = this.transactionManager.get(input.transaction_id);

      if (!tx) {
        return {
          success: false,
          error: new Error(`Transaction ${input.transaction_id} not found`),
        };
      }

      if (isTerminalStatus(tx.status)) {
        return {
          success: false,
          error: new Error(
            `Transaction ${input.transaction_id} is already ${tx.status}; refusing to apply`,
          ),
        };
      }

      provenance = await checkGrantProvenance(
        input.grant,
        this.grantSignaturePort,
      );

      // Fail closed (brief item 1b): a present-but-refused pending mutation
      // is a denial, never "no mutation, apply nothing, commit anyway".
      const pendingRead = readPendingMutationStatus(tx);
      if (pendingRead.status === "refused") {
        const reason =
          "Pending manifest mutation was refused by the snapshot reader (hostile or malformed payload); nothing was applied";
        const traceResult = await this.appendTrace(
          input,
          provenance,
          tx.id,
          null,
          "grant_denied",
        );
        return {
          success: false,
          error: new PendingMutationRefusedError(
            refusalMessage(reason, traceResult),
          ),
        };
      }
      pending = pendingRead.status === "ok" ? pendingRead.mutation : null;
      const grantCheck = this.checkGrant(provenance, pending);

      if (!grantCheck.allowed) {
        const traceResult = await this.appendTrace(
          input,
          provenance,
          tx.id,
          pending,
          grantCheck.code,
        );
        return {
          success: false,
          error: new Error(refusalMessage(grantCheck.reason, traceResult)),
        };
      }

      const claimed = this.transactionManager.compareAndSetStatus(
        input.transaction_id,
        "pending",
        "speculative",
      );

      if (!claimed) {
        await this.appendTrace(input, provenance, tx.id, pending, "error");
        return {
          success: false,
          error: new Error(
            `Transaction ${input.transaction_id} could not be claimed for processing`,
          ),
        };
      }

      const previousStatus = tx.status;
      let applied: AppliedMutation | undefined;

      try {
        if (pending) {
          applied = await applyPendingManifestMutation(pending, {
            manifestWrite: this.manifestWritePort,
            scaffolding: this.scaffoldingPort,
            eventBus: this.eventBusPort,
          });
        }
      } catch (error) {
        this.transactionManager.fail(input.transaction_id, String(error));
        await this.appendTrace(input, provenance, tx.id, pending, "error");
        return { success: false, error: error as Error };
      }

      const committed = this.transactionManager.commit(input.transaction_id);

      if (!committed) {
        await this.appendTrace(input, provenance, tx.id, pending, "error");
        return {
          success: false,
          error: new Error("Failed to commit transaction"),
        };
      }

      const traceResult = await this.appendTrace(
        input,
        provenance,
        tx.id,
        pending,
        "completed",
        applied,
      );

      return {
        success: true,
        value: {
          transaction: committed,
          previous_status: previousStatus,
          new_status: committed.status,
          applied,
          ...(traceResult.success
            ? {}
            : { trace_write_error: traceResult.error.message }),
        },
      };
    } catch (error) {
      if (tx) {
        await this.appendTrace(input, provenance, tx.id, pending, "error");
      }
      return {
        success: false,
        error: error as Error,
      };
    }
  }

  /**
   * Grant present and signed by this repo's trusted issuer, mode "write",
   * within its expiry/revocation window, and — when there is a pending
   * mutation to apply — that mutation's tool, context, and write path(s)
   * are all within the grant. Fail closed: any missing or failing check
   * denies before `compareAndSetStatus` claims the transaction, so nothing
   * is written and no compensation is needed.
   *
   * The signature check (`checkGrantProvenance`) runs first and independently
   * of every other check: a grant with every field a caller could want, but no
   * valid signature, is not "close" to authorized — it is exactly the
   * self-asserted grant docs/kernel/GRANT.md's "Enforcement point" warns is not
   * enforcement at all on its own. Scope checks below only run once provenance
   * is settled.
   */
  private checkGrant(
    provenance: ProvenanceCheck,
    pending: PendingManifestMutation | null,
  ): GrantCheck {
    if (!provenance.allowed) return provenance;
    const verified = provenance.grant;

    const modeCheck = checkGrantMode(verified);
    if (!modeCheck.allowed) return modeCheck;

    const windowCheck = checkGrantWindow(verified, this.now());
    if (!windowCheck.allowed) return windowCheck;

    if (pending) {
      const mutationCheck = checkMutationAgainstGrant(
        verified,
        deriveMutationRef(pending),
        pending,
      );
      if (!mutationCheck.allowed) return mutationCheck;
    }

    return { allowed: true };
  }

  /**
   * Returns the write's own Result rather than swallowing it: a caller
   * that commits a mutation but loses its evidence line needs to know,
   * not be told a silent success (docs/kernel/TRACE.md — an accept
   * without a Trace line is a defect, one layer up from a write with no
   * grant check at all).
   *
   * The call's `args`/`result` are the pending mutation's own input and
   * (when the mutation actually ran) its outcome — not the accept
   * wrapper's own `transaction_id`/halt_reason — so a reader digesting
   * this record's tool_call is verifying the named mutation's evidence,
   * not the accept call that carried it.
   */
  private async appendTrace(
    input: AcceptTransactionToolInput,
    provenance: ProvenanceCheck,
    transactionId: string,
    pending: PendingManifestMutation | null,
    haltReason: HaltReason,
    appliedResult?: AppliedMutation,
  ): Promise<Result<TraceOutcome, Error>> {
    // Anything but a non-empty string would make a line the reader refuses.
    const goalId =
      typeof input.goal_id === "string" && input.goal_id.length > 0
        ? input.goal_id
        : undefined;
    const toolName = pending
      ? deriveMutationRef(pending).tool
      : "hexagen_accept_transaction";
    const args: unknown = pending
      ? pending.input
      : { transaction_id: input.transaction_id };
    if (!provenance.allowed) {
      // No grant to cite, so this is its own record kind, never evidence of
      // a write. The adapter decides whether its trace can hold it.
      const missing = await this.traceWritePort.appendGrantMissing({
        tool: toolName,
        args,
        goal_id: goalId,
        reason: provenance.record,
        time: this.now().toISOString(),
      });
      return missing.success
        ? {
            success: true,
            value: { recorded: missing.value?.recorded !== false },
          }
        : missing;
    }
    const result: unknown = appliedResult ?? { halt_reason: haltReason };
    const now = this.now().toISOString();

    const appended = await this.traceWritePort.appendLine({
      grant_id: provenance.grant.id,
      goal_id: goalId ?? input.transaction_id,
      tool_call: {
        name: toolName,
        args,
        result,
        time: now,
      },
      halt_reason: haltReason,
      transaction_ids: [transactionId],
      started_at: now,
      ended_at: now,
    });
    // This caller has no use for the receipt; only success or failure.
    return appended.success
      ? { success: true, value: { recorded: true } }
      : appended;
  }
}
