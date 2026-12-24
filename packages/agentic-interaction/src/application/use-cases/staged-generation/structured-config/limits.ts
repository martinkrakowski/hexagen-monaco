import type { LoadOptions } from "js-yaml";
import {
  StructuredConfigContextLimitError,
  StructuredConfigShapeError,
  formatConfigPath,
} from "./shape-error";

/**
 * Longest config text `parseStructuredConfig` accepts, in characters. Never
 * lower than `MAX_LOOSE_SPEC_INPUT_CHARS`, which the tests pin.
 */
export const MAX_STRUCTURED_CONFIG_CHARS = 200_000;

/**
 * Most values a config may hold once every YAML alias is written out; out of
 * reach without aliases.
 */
export const MAX_STRUCTURED_CONFIG_NODES = MAX_STRUCTURED_CONFIG_CHARS;

/**
 * Most text (keys plus string values) a config may hold once every YAML alias
 * is written out: five times the length limit, room for ordinary reuse.
 */
export const MAX_STRUCTURED_CONFIG_TEXT = 5 * MAX_STRUCTURED_CONFIG_CHARS;

/** Deepest list/map nesting accepted (the deepest corpus file uses 7). */
export const MAX_STRUCTURED_CONFIG_DEPTH = 100;

/**
 * Most bounded contexts one generation run takes, from an imported config or a
 * description. Port mapping and type review ask the model once per context.
 * Matches the codec generators' context limit.
 */
export const MAX_GENERATION_CONTEXTS = 64;

/**
 * The one key no map may hold: assigning to it replaces an object's prototype
 * instead of adding an entry. Other names of built-in members (`constructor`,
 * `prototype`, `toString`) are ordinary keys; lookups by name use own keys only.
 */
const RESERVED_KEY = "__proto__";

export function assertConfigLength(rawConfig: string): void {
  if (rawConfig.length > MAX_STRUCTURED_CONFIG_CHARS) {
    throw new StructuredConfigShapeError(
      `Config is too large (exceeds ${MAX_STRUCTURED_CONFIG_CHARS.toLocaleString("en-US")} characters).`,
    );
  }
}

export function assertContextCount(count: number): void {
  if (count > MAX_GENERATION_CONTEXTS) {
    throw new StructuredConfigContextLimitError(
      `Config declares too many bounded contexts: ${count.toLocaleString("en-US")} ` +
        `(limit: ${MAX_GENERATION_CONTEXTS}). Split it into smaller configs.`,
    );
  }
}

function assertWithinBudget(nodes: number, text: number): void {
  if (
    nodes > MAX_STRUCTURED_CONFIG_NODES ||
    text > MAX_STRUCTURED_CONFIG_TEXT
  ) {
    throw new StructuredConfigShapeError(
      `Config is too large once its YAML aliases are written out ` +
        `(limit: ${MAX_STRUCTURED_CONFIG_NODES.toLocaleString("en-US")} values and ` +
        `${MAX_STRUCTURED_CONFIG_TEXT.toLocaleString("en-US")} characters of text).`,
    );
  }
}

function tooDeep(): StructuredConfigShapeError {
  return new StructuredConfigShapeError(
    `Config is nested too deeply (limit: ${MAX_STRUCTURED_CONFIG_DEPTH} levels).`,
  );
}

/** Text weight of a leaf. Binary data prints as up to four characters a byte. */
function textWeight(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (ArrayBuffer.isView(value)) return value.byteLength * 4;
  return 0;
}

function isContainer(value: unknown): value is object {
  return (
    typeof value === "object" && value !== null && !ArrayBuffer.isView(value)
  );
}

/**
 * js-yaml options that apply the limits WHILE a document is read. js-yaml has
 * no alias limit of its own, and a merge key (`<<: *base`) copies the aliased
 * map during the load, before the finished value could be measured. The
 * listener runs once per node read, an alias included, and adds that node's own
 * size, so the work of a load stays proportional to the budget. Without
 * aliases the sum is the document itself, which the length limit keeps below
 * the budget. Use a fresh object per load: the counts belong to one call.
 */
export function boundedLoadOptions(): LoadOptions {
  let nodes = 0;
  let text = 0;
  let depth = 0;
  let counted: unknown;
  return {
    listener(event, state) {
      if (event === "open") {
        depth += 1;
        counted = undefined;
        // One more than the container limit: the innermost open node may be a
        // plain value, which adds no level.
        if (depth > MAX_STRUCTURED_CONFIG_DEPTH + 1) throw tooDeep();
        return;
      }
      depth -= 1;
      const value: unknown = state.result;
      if (value === counted) return; // js-yaml may close one node twice
      counted = value;
      if (Array.isArray(value)) nodes += value.length;
      else if (isContainer(value)) {
        // Keys count here too: js-yaml writes an aliased list used as a key
        // (`? *names`) out as text, which no node of its own stands for.
        const keys = Object.keys(value);
        nodes += keys.length;
        for (const key of keys) text += key.length;
      } else text += textWeight(value);
      assertWithinBudget(nodes, text);
    },
  };
}

interface Measured {
  nodes: number;
  text: number;
  /** Container levels from this value down; 0 for a leaf. */
  height: number;
}

/**
 * Check a parsed config against the size and depth limits and refuse reserved
 * keys, wherever they stand. Sizes are those of the config with every alias
 * written out, but each distinct object is visited ONCE and its totals reused,
 * so a value shared many times costs the walk nothing extra. A config that
 * contains itself (`&a [*a]`) has no such size and is refused.
 */
export function assertConfigWithinLimits(parsed: unknown): void {
  const measured = new Map<object, Measured | "open">();
  const path: Array<string | number> = [];

  const measure = (value: unknown, depth: number): Measured => {
    if (!isContainer(value)) {
      return { nodes: 1, text: textWeight(value), height: 0 };
    }
    const known = measured.get(value);
    if (known === "open") {
      throw new StructuredConfigShapeError(
        `Config must not contain itself: "${formatConfigPath(path)}" is an alias of a value it is part of.`,
      );
    }
    if (known) {
      if (depth + known.height > MAX_STRUCTURED_CONFIG_DEPTH) throw tooDeep();
      return known;
    }
    if (depth + 1 > MAX_STRUCTURED_CONFIG_DEPTH) throw tooDeep();

    measured.set(value, "open");
    const total: Measured = { nodes: 1, text: 0, height: 1 };
    const visit = (key: string | number, child: unknown) => {
      path.push(key);
      const size = measure(child, depth + 1);
      path.pop();
      total.nodes += size.nodes;
      total.text += size.text;
      total.height = Math.max(total.height, size.height + 1);
      assertWithinBudget(total.nodes, total.text);
    };
    if (Array.isArray(value)) {
      value.forEach((child, index) => visit(index, child));
    } else {
      for (const [key, child] of Object.entries(value)) {
        if (key === RESERVED_KEY) {
          throw new StructuredConfigShapeError(
            `Config must not use the reserved key "${key}" (at "${formatConfigPath([...path, key])}"). Rename it.`,
          );
        }
        total.text += key.length;
        visit(key, child);
      }
      // An author's key `toString` hides the built-in method, and printing such
      // a map would throw. Let it print like every other map.
      if (Object.hasOwn(value, "toString")) {
        Object.defineProperty(value, Symbol.toPrimitive, {
          value: () => "[object Object]",
          configurable: true, // a multi-document merge measures parts again
        });
      }
    }
    measured.set(value, total);
    return total;
  };

  measure(parsed, 0);
}
