import type { ToolDefinition } from "./tool-definition.js";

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

export const listTransactionsTool: ToolDefinition = {
  name: "hexagen_list_transactions",
  description: "List all transactions with optional status filter",
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["pending", "speculative", "committed", "rolled_back"],
        description: "Filter by transaction status (optional)",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        description: "Maximum number of transactions to return (optional)",
      },
      offset: {
        type: "integer",
        minimum: 0,
        maximum: 10000,
        description: "Number of transactions to skip before paging (optional)",
      },
    },
  },
  handler: async (args, deps) => {
    if (!isPlainObject(args)) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: "arguments must be a plain object" },
        ],
      };
    }

    const rawStatus = ownValue(args, "status");
    let status:
      | "pending"
      | "speculative"
      | "committed"
      | "rolled_back"
      | undefined;
    if (rawStatus !== undefined) {
      if (typeof rawStatus !== "string" || !VALID_STATUSES.has(rawStatus)) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: 'status must be one of "pending", "speculative", "committed", "rolled_back"',
            },
          ],
        };
      }
      status = rawStatus as
        | "pending"
        | "speculative"
        | "committed"
        | "rolled_back";
    }

    const rawLimit = ownValue(args, "limit");
    if (rawLimit !== undefined) {
      if (
        typeof rawLimit !== "number" ||
        !Number.isFinite(rawLimit) ||
        !Number.isInteger(rawLimit) ||
        rawLimit < 1 ||
        rawLimit > 100
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "limit must be an integer between 1 and 100",
            },
          ],
        };
      }
    }

    const rawOffset = ownValue(args, "offset");
    if (rawOffset !== undefined) {
      if (
        typeof rawOffset !== "number" ||
        !Number.isFinite(rawOffset) ||
        !Number.isInteger(rawOffset) ||
        rawOffset < 0 ||
        rawOffset > 10000
      ) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "offset must be an integer between 0 and 10000",
            },
          ],
        };
      }
    }

    const result = await deps.listTransactionsToolUseCase.execute({
      status,
      limit: rawLimit as number | undefined,
      offset: rawOffset as number | undefined,
    });
    if (!result.success) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              result.error instanceof Error
                ? result.error.message
                : String(result.error ?? "Unknown error"),
          },
        ],
      };
    }
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(result.value, null, 2) },
      ],
    };
  },
};
