import type { TransactionManagerPort } from "@hexagen/transaction-system";

/**
 * Shared input handling for manifest-mutation proposals: a single safe
 * identifier rule for proposal names and a single pending-proposal cap.
 * Names accepted for creation are accepted for removal — one shared rule
 * per name kind.
 */

/** A proposal identifier: letter first, then letters/digits/underscores, max 63 chars. */
export const SAFE_PROPOSAL_IDENTIFIER_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** Maximum number of pending proposals before new ones are refused. */
export const MAX_PENDING_PROPOSALS = 64;

/** Typed refusal for a proposal name that is not a safe identifier. */
export class InvalidProposalNameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidProposalNameError";
  }
}

/** Typed refusal when the pending-proposal cap has been reached. */
export class PendingProposalLimitExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PendingProposalLimitExceededError";
  }
}

/** Typed refusal for a missing or non-conforming transaction manager port. */
export class ProposalTransactionPortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalTransactionPortError";
  }
}

/**
 * Refuse any value that is not a safe proposal identifier: null,
 * undefined, non-strings, empty/whitespace strings, and strings outside
 * SAFE_PROPOSAL_IDENTIFIER_PATTERN all throw InvalidProposalNameError.
 * The refusal echoes at most a 32-character escaped preview of the value.
 */
export function assertSafeProposalIdentifier(
  value: unknown,
  fieldName: string,
): string {
  const preview =
    typeof value === "string"
      ? JSON.stringify(value.slice(0, 32))
      : typeof value;
  if (
    typeof value !== "string" ||
    !SAFE_PROPOSAL_IDENTIFIER_PATTERN.test(value)
  ) {
    throw new InvalidProposalNameError(
      `${fieldName} must be a safe proposal identifier ` +
        `(letter first, then letters/digits/underscores, max 63 characters): ${preview}`,
    );
  }
  return value;
}

/**
 * Refuse when the transaction manager port is missing, does not expose
 * `begin`/`list`, misbehaves, or already holds MAX_PENDING_PROPOSALS
 * pending transactions. Dry-runs must not call this — they never begin.
 */
export function assertPendingProposalCapacity(
  transactionManager: TransactionManagerPort | null | undefined,
): void {
  if (
    !transactionManager ||
    typeof transactionManager.begin !== "function" ||
    typeof transactionManager.list !== "function"
  ) {
    throw new ProposalTransactionPortError(
      "TransactionManagerPort with begin and list is required",
    );
  }
  let pending: unknown;
  try {
    pending = transactionManager.list("pending");
  } catch (cause) {
    throw new ProposalTransactionPortError(
      `listing pending transactions failed: ${String(cause)}`,
    );
  }
  if (!Array.isArray(pending)) {
    throw new ProposalTransactionPortError(
      "TransactionManagerPort.list did not return an array of pending transactions",
    );
  }
  if (pending.length >= MAX_PENDING_PROPOSALS) {
    throw new PendingProposalLimitExceededError(
      `pending proposal cap reached (${MAX_PENDING_PROPOSALS}); accept or reject an existing proposal first`,
    );
  }
}
