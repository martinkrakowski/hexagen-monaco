import { BOUNDED_CONTEXT_TYPES } from "@hexagen/shared";
import type { TransactionManagerPort } from "@hexagen/transaction-system";

/**
 * Shared input handling for manifest-mutation proposals: a single safe
 * identifier rule for proposal names and a single pending-proposal cap.
 * Names accepted for creation are accepted for removal — one shared rule
 * per name kind.
 */

/** A proposal identifier: letter first, then letters/digits/underscores, max 63 chars. */
export const SAFE_PROPOSAL_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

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
 * Bounded escaped preview of a refused value: at most 32 source characters
 * (JSON-escaped for strings) so refusals never echo long untrusted input.
 */
function boundedPreview(value: unknown): string {
  return typeof value === "string"
    ? JSON.stringify(value.slice(0, 32))
    : typeof value;
}

/** Matches any line terminator the `$` anchor would tolerate before. */
const LINE_TERMINATOR_PATTERN = /[\r\n\u2028\u2029]/;

/**
 * Refuse any value that is not a safe proposal identifier: null,
 * undefined, non-strings, empty/whitespace strings, and strings outside
 * SAFE_PROPOSAL_IDENTIFIER_PATTERN all throw InvalidProposalNameError.
 * Line terminators are refused explicitly, so a trailing newline can never
 * slip past the pattern's end anchor. The refusal echoes at most a
 * 32-character escaped preview of the value.
 */
export function assertSafeProposalIdentifier(
  value: unknown,
  fieldName: string,
): string {
  if (
    typeof value !== "string" ||
    LINE_TERMINATOR_PATTERN.test(value) ||
    !SAFE_PROPOSAL_IDENTIFIER_PATTERN.test(value)
  ) {
    throw new InvalidProposalNameError(
      `${fieldName} must be a safe proposal identifier ` +
        `(letter first, then letters/digits/underscores, max 63 characters): ${boundedPreview(value)}`,
    );
  }
  return value;
}

/**
 * The single context-name rule shared by create-context and the removal
 * tools, so a name accepted for creation is accepted for removal.
 * Messages mirror the create-context wording.
 */
export function validateContextName(name: string): {
  valid: boolean;
  errors: string[];
} {
  const errors: string[] = [];

  if (!name.trim()) {
    errors.push("name is required");
  } else if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
    errors.push("name must be lowercase kebab-case (e.g., 'user-management')");
  } else if (name.length < 3) {
    errors.push("name must be at least 3 characters");
  } else if (name.length > 50) {
    errors.push("name must be less than 50 characters");
  }

  const reserved = ["shared", "core", "root", "system"];
  if (reserved.includes(name.toLowerCase())) {
    errors.push(`cannot use reserved name '${name}'`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * The one copy of create-context's input rules: the type must be a known
 * bounded-context type and the name must pass validateContextName.
 * Returns the refusal message, or null when both are acceptable.
 */
export function contextInputRefusal(
  type: string | undefined,
  name: string,
): string | null {
  if (!type || !(BOUNDED_CONTEXT_TYPES as readonly string[]).includes(type)) {
    return `type must be one of: ${BOUNDED_CONTEXT_TYPES.join(", ")}`;
  }
  const validation = validateContextName(name);
  return validation.valid ? null : validation.errors.join("; ");
}

/**
 * Refuse any value that is not a context name exactly as create-context
 * accepts them (lowercase kebab-case): null, undefined, non-strings, and
 * strings failing validateContextName all throw InvalidProposalNameError.
 * Line terminators are refused explicitly. The refusal echoes at most a
 * 32-character escaped preview of the value.
 */
export function assertContextName(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || LINE_TERMINATOR_PATTERN.test(value)) {
    throw new InvalidProposalNameError(
      `${fieldName} must be a valid context name: ${boundedPreview(value)}`,
    );
  }
  const { valid, errors } = validateContextName(value);
  if (!valid) {
    throw new InvalidProposalNameError(
      `${fieldName}: ${errors.join("; ")} (${boundedPreview(value)})`,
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
