// Shared input guards for the removal tool use cases. Each removal use case
// runs the same checks, so they live in one place instead of being copied.

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_STRING_LENGTH = 4096;

export function assertPlainObject(
  input: unknown,
): asserts input is Record<string, unknown> {
  if (input === null || input === undefined) {
    throw new Error("input must be a plain object");
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error("input must be a plain object");
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error("input must be a plain object");
  }
  // Array-like (own `length` property on a non-array object) is refused
  // before any iteration.
  if (Object.prototype.hasOwnProperty.call(input, "length")) {
    throw new Error("input must be a plain object");
  }
  for (const key of Object.getOwnPropertyNames(input)) {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (
      desc &&
      (typeof desc.get === "function" || typeof desc.set === "function")
    ) {
      throw new Error("input must not contain accessor properties");
    }
  }
  for (const key of Object.getOwnPropertyNames(input)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error("input contains forbidden key");
    }
  }
}

export function requireString(
  input: Record<string, unknown>,
  field: string,
  fields: readonly string[],
): string {
  const value = input[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${fields.join(" and ")} are required`);
  }
  if (value.length > MAX_STRING_LENGTH) {
    throw new Error(`${field} exceeds maximum length`);
  }
  return value;
}

export function requireOptionalBoolean(
  input: Record<string, unknown>,
  field: string,
): boolean | undefined {
  const value = input[field];
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${field} must be a boolean`);
  }
  return value;
}

export function requirePortDirection(
  input: Record<string, unknown>,
  field: string,
): "inbound" | "outbound" {
  const value = input[field];
  if (value !== "inbound" && value !== "outbound") {
    throw new Error("direction must be inbound or outbound");
  }
  return value;
}
