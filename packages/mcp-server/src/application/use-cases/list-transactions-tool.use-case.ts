import type { TransactionManagerPort } from "@hexagen/transaction-system";
import type { Result } from "@hexagen/shared";
import type {
  ListTransactionsToolInput,
  ListTransactionsToolPort,
  ListTransactionsToolResult,
} from "../ports/in/list-transactions-tool.port.js";

/** Page size applied when the caller omits `limit`. */
export const DEFAULT_LIST_LIMIT = 50;
/** Upper bound accepted for `limit`. */
export const MAX_LIST_LIMIT = 100;
/** Upper bound accepted for `offset`. */
export const MAX_LIST_OFFSET = 10_000;

const VALID_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "speculative",
  "committed",
  "rolled_back",
]);

const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "status",
  "limit",
  "offset",
]);

type PlainObject = Record<string, unknown>;

/**
 * Structural check for a plain data object: own string-keyed and symbol-keyed
 * data properties only, enumerable or not, a null or `Object.prototype`
 * prototype, no arrays or array-like shapes, no accessors, no symbols, and no
 * reserved or unexpected keys. Getters are never invoked.
 */
function isPlainObject(value: unknown): value is PlainObject {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = value as PlainObject;
  for (const key of Reflect.ownKeys(record)) {
    if (typeof key === "symbol") return false;
    if (POLLUTING_KEYS.has(key)) return false;
    if (!ALLOWED_KEYS.has(key)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return false;
    if (typeof descriptor.get === "function") return false;
    if (typeof descriptor.set === "function") return false;
  }
  return true;
}

/**
 * Reads an allowed field through its own data descriptor only, so values
 * inherited from a prototype chain are never picked up.
 */
function ownValue(record: PlainObject, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

/**
 * ListTransactionsToolUseCase — List all transactions via MCP
 *
 * Allows AI agents to query all transactions, optionally filtered by status
 * and paginated with `limit`/`offset`. Useful for discovering pending
 * transactions that need review.
 *
 * ADR-0048: implements the inbound `ListTransactionsToolPort` the MCP handler
 * calls; is handed the outbound `TransactionManagerPort` an infrastructure
 * adapter implements.
 */
export class ListTransactionsToolUseCase implements ListTransactionsToolPort {
  constructor(private readonly transactionManager: TransactionManagerPort) {}

  async execute(
    input: ListTransactionsToolInput = {},
  ): Promise<Result<ListTransactionsToolResult>> {
    try {
      if (!isPlainObject(input)) {
        return {
          success: false,
          error: new Error("input must be a plain data object"),
        };
      }

      let status: ListTransactionsToolInput["status"];
      const rawStatus = ownValue(input, "status");
      if (rawStatus !== undefined) {
        if (
          typeof rawStatus !== "string" ||
          !VALID_STATUSES.has(rawStatus)
        ) {
          return {
            success: false,
            error: new Error(
              'status must be one of "pending", "speculative", "committed", "rolled_back"',
            ),
          };
        }
        status = rawStatus as ListTransactionsToolInput["status"];
      }

      const rawLimit = ownValue(input, "limit");
      const limit =
        rawLimit === undefined ? DEFAULT_LIST_LIMIT : rawLimit;
      if (
        typeof limit !== "number" ||
        !Number.isFinite(limit) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > MAX_LIST_LIMIT
      ) {
        return {
          success: false,
          error: new Error(
            `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`,
          ),
        };
      }

      const rawOffset = ownValue(input, "offset");
      const offset = rawOffset === undefined ? 0 : rawOffset;
      if (
        typeof offset !== "number" ||
        !Number.isFinite(offset) ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > MAX_LIST_OFFSET
      ) {
        return {
          success: false,
          error: new Error(
            `offset must be an integer between 0 and ${MAX_LIST_OFFSET}`,
          ),
        };
      }

      const manager: TransactionManagerPort | undefined =
        this.transactionManager;
      if (manager === undefined) {
        return {
          success: false,
          error: new Error("transaction manager port is unavailable"),
        };
      }
      if (typeof manager.list !== "function") {
        return {
          success: false,
          error: new Error("transaction manager port does not support list"),
        };
      }

      const all: unknown = manager.list(status);
      if (!Array.isArray(all)) {
        return {
          success: false,
          error: new Error("transaction listing did not return an array"),
        };
      }

      const transactions = all.slice(offset, offset + limit);

      return {
        success: true,
        value: {
          transactions,
          count: transactions.length,
          total: all.length,
          limit,
          offset,
          filtered_by_status: status,
        },
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }
}

// Made with Bob
