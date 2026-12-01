// packages/ontology/src/core/StoredProcedureExtractor.ts
//
// Deterministic, proposal-only stored-procedure signature extractor. Parses
// untrusted `CREATE [OR REPLACE] FUNCTION | PROCEDURE` routine DDL into
// signature-only review proposals (`name`, parameter `name` + `type`, and
// `tables_touched` by table name only). Routine bodies, string/numeric
// literals, comments, and DEFAULT expressions are consumed by the scanner and
// NEVER echoed in proposals, errors, or serialized output.
//
// This module is part of the environment-agnostic core: ZERO `node:*`
// imports. Filesystem access lives in `adapters/node/storedProcedures.ts`.

import {
  err,
  ok,
  OntologyCodecError,
  type IsProxyDetector,
  type OntologyCodecErrorCode,
  type Result,
} from "./OntologyAst.js";
import { MAX_STRING_LENGTH, compareCodePoint } from "./OntologyCodec.js";
import {
  DISCOVERY_DATA_ONLY_NOTICE,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  buildClock,
  checkBudget,
  refusePollutingOwnKeys,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";
import {
  MAX_DISCOVERY_SOURCE_BYTES,
  utf8ByteLengthBounded,
} from "./SqlDdlReader.js";

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Hard cap on parameters per routine. */
export const MAX_ROUTINE_PARAMS = 64;

/** Hard cap on deduplicated touched tables per routine. */
export const MAX_TOUCHED_TABLES = 64;

/** Hard cap on parenthesis / block nesting depth in the SQL input. */
export const MAX_NESTING_DEPTH = 64;

/**
 * How often (in loop iterations) the long scanning loops re-check the parse
 * budget: on the first iteration and then every `BUDGET_CHECK_INTERVAL`th.
 * A bounded input can otherwise spend unbounded time inside one loop before
 * the next stage-level check observes the expired deadline.
 */
const BUDGET_CHECK_INTERVAL = 1024;

/** Whether a long scanning loop is due to re-check the parse budget. */
function budgetCheckDue(ticks: number): boolean {
  return ticks === 1 || ticks % BUDGET_CHECK_INTERVAL === 0;
}

/** Routine identifier grammar (same shape as the ontology identifier). */
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** Parameter mode keywords accepted before a parameter name. */
const PARAM_MODES: ReadonlySet<string> = new Set([
  "IN",
  "OUT",
  "INOUT",
  "VARIADIC",
]);

/**
 * Words that may legitimately follow a table reference inside a routine body
 * (clause keywords and common procedural words). A bare word outside this set
 * is treated as a table alias; a bare word inside it is left for the main
 * clause scan.
 */
const CLAUSE_KEYWORDS: ReadonlySet<string> = new Set([
  "AND",
  "AS",
  "ASC",
  "BEGIN",
  "BY",
  "CASE",
  "CROSS",
  "DELETE",
  "DESC",
  "ELSE",
  "END",
  "EXCEPT",
  "EXECUTE",
  "FETCH",
  "FOR",
  "FROM",
  "FULL",
  "GROUP",
  "HAVING",
  "IF",
  "IN",
  "INNER",
  "INSERT",
  "INTERSECT",
  "INTO",
  "IS",
  "JOIN",
  "LEFT",
  "LIMIT",
  "LOOP",
  "MERGE",
  "NATURAL",
  "NOT",
  "NULL",
  "OFFSET",
  "ON",
  "OR",
  "ORDER",
  "OUTER",
  "PERFORM",
  "RAISE",
  "RETURN",
  "RETURNING",
  "RIGHT",
  "SELECT",
  "SET",
  "TABLE",
  "THEN",
  "TRUNCATE",
  "UNION",
  "UPDATE",
  "USING",
  "VALUES",
  "WHEN",
  "WHERE",
  "WHILE",
  "WITH",
]);

// ---------------------------------------------------------------------------
// AST + options
// ---------------------------------------------------------------------------

export interface StoredProcedureParameter {
  readonly name: string;
  readonly type: string;
}

export interface StoredProcedureProposal {
  readonly name: string;
  readonly kind: "function" | "procedure";
  readonly parameters: readonly StoredProcedureParameter[];
  /** Deduplicated, code-point-sorted table names (schema prefix stripped). */
  readonly tables_touched: readonly string[];
  readonly status: "pending";
  readonly provenance: {
    readonly source: string;
    readonly path: string;
  };
}

export interface StoredProcedureReviewDocument {
  readonly schema_version: "1.0";
  readonly target: string;
  readonly data_only_notice: string;
  readonly proposals: readonly StoredProcedureProposal[];
}

/** Injected options for `extractStoredProcedureProposals`. */
export interface ExtractStoredProcedureOptions {
  /** Injected clock used to enforce `MAX_PARSE_BUDGET_MS`. */
  readonly now?: () => number;
  /** When true, a `now` function MUST be provided. */
  readonly useCustomClock?: boolean;
  /**
   * Engine-level Proxy detector (e.g. `util.types.isProxy`), injected by the
   * host adapter. When provided, the options bag itself is checked BEFORE any
   * descriptor read and a detected Proxy is refused outright: a transparent
   * Proxy whose traps forward ordinary descriptors would otherwise pass
   * descriptor-only validation.
   */
  readonly isProxy?: IsProxyDetector;
}

function fail(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): Result<never> {
  return err(new OntologyCodecError(code, path, message));
}

/** Validate the untrusted `options` bag of `extractStoredProcedureProposals`. */
export function readExtractStoredProcedureOptions(
  options: unknown,
): Result<ExtractStoredProcedureOptions> {
  if (options === undefined) return ok({});
  // `Array.isArray` performs reflection that can THROW (e.g. on a revoked
  // Proxy): wrap it so a hostile bag becomes a typed refusal, never an
  // escaping exception.
  let optionsIsArray: boolean;
  try {
    optionsIsArray = Array.isArray(options);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "reflection threw while inspecting options (hostile or revoked Proxy)",
    );
  }
  if (options === null || typeof options !== "object" || optionsIsArray) {
    return fail(
      "HOSTILE_INPUT",
      "options",
      `options must be a plain object, not ${
        options === null ? "null" : optionsIsArray ? "an array" : typeof options
      }`,
    );
  }
  const bag = options as object;
  // A transparent Proxy (traps forwarding ordinary descriptors) defeats
  // throwing reflection and descriptor-only reads alike. If the caller
  // injected a proxy detector, consult it BEFORE any other descriptor read
  // and refuse a detected Proxy outright.
  let isProxyDesc: PropertyDescriptor | undefined;
  try {
    isProxyDesc = Object.getOwnPropertyDescriptor(bag, "isProxy");
  } catch {
    return fail(
      "HOSTILE_INPUT",
      "options",
      'reflection threw while reading "isProxy" at options (hostile Proxy trap)',
    );
  }
  let isProxy: IsProxyDetector | undefined;
  if (isProxyDesc !== undefined) {
    if ("get" in isProxyDesc || "set" in isProxyDesc) {
      return fail(
        "HOSTILE_INPUT",
        "options",
        'field "isProxy" of options is an accessor (getters are never invoked)',
      );
    }
    if (typeof isProxyDesc.value !== "function") {
      return fail(
        "HOSTILE_INPUT",
        "options",
        "options.isProxy must be a function proxy detector when provided",
      );
    }
    isProxy = isProxyDesc.value as IsProxyDetector;
    let detectedProxy: boolean;
    try {
      detectedProxy = isProxy(bag) === true;
    } catch {
      return fail(
        "HOSTILE_INPUT",
        "options",
        "the injected proxy detector threw while inspecting options",
      );
    }
    if (detectedProxy) {
      return fail(
        "HOSTILE_INPUT",
        "options",
        "options must not be a Proxy (descriptor-only reads are required)",
      );
    }
  }
  const polluting = refusePollutingOwnKeys(options, "options");
  if (!polluting.success) return polluting;
  let now: unknown;
  let useCustomClock: unknown;
  for (const key of ["now", "useCustomClock"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return fail(
        "HOSTILE_INPUT",
        "options",
        `reflection threw while reading "${key}" at options (hostile Proxy trap)`,
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return fail(
        "HOSTILE_INPUT",
        "options",
        `field "${key}" of options is an accessor (getters are never invoked)`,
      );
    }
    if (key === "now") now = desc.value;
    else useCustomClock = desc.value;
  }
  if (now !== undefined && typeof now !== "function") {
    return fail(
      "HOSTILE_INPUT",
      "now",
      "options.now must be a function clock when provided",
    );
  }
  if (useCustomClock !== undefined) {
    if (typeof useCustomClock !== "boolean") {
      return fail(
        "UNSUPPORTED_TYPE",
        "useCustomClock",
        "options.useCustomClock must be a boolean",
      );
    }
    if (useCustomClock && typeof now !== "function") {
      return fail(
        "UNSUPPORTED_TYPE",
        "now",
        "options.now must be a function clock when useCustomClock is enabled",
      );
    }
  }
  return ok({
    now: now as (() => number) | undefined,
    useCustomClock: useCustomClock as boolean | undefined,
    isProxy,
  });
}

// ---------------------------------------------------------------------------
// Bounded UTF-8 byte-length scan (same contract as SqlDdlReader)
// ---------------------------------------------------------------------------

/**
 * Compute the UTF-8 byte length of `text`, stopping as soon as the running
 * count exceeds `limit`. Re-exported from `SqlDdlReader`, which owns the
 * canonical implementation.
 */
export { utf8ByteLengthBounded } from "./SqlDdlReader.js";

// ---------------------------------------------------------------------------
// Comment/literal stripping + top-level statement splitting (one bounded scan)
// ---------------------------------------------------------------------------

/**
 * Strip `--` line comments and `/* ... `*`/` block comments (recognized only
 * outside single-quoted literals and dollar-quoted blocks, whose contents are
 * consumed without echoing) and split the input on top-level `;` separators.
 * Refuses unbalanced parens, depth above `MAX_NESTING_DEPTH`, unterminated
 * strings / dollar blocks / comments, and trailing garbage.
 */
function stripCommentsAndSplit(
  sql: string,
  clock: DecodeClock,
): Result<string[]> {
  const statements: string[] = [];
  let current = "";
  let depth = 0;
  let i = 0;
  let ticks = 0;
  const len = sql.length;
  while (i < len) {
    ticks++;
    if (budgetCheckDue(ticks)) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
    }
    const c = sql[i];
    if (c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= len) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated string literal in SQL input",
          );
        }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      // Literal contents are dropped and never echoed.
      current += "''";
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const tag = matchDollarTag(sql, i);
      if (tag !== undefined) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated dollar-quoted block in SQL input",
          );
        }
        // The dollar-quoted block is copied verbatim: the tokenizer needs the
        // real tags to recover the body, and the scanner has already proven
        // the block cannot contain a statement-splitting `;`.
        current += sql.slice(i, close + tag.length);
        i = close + tag.length;
        continue;
      }
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < len && sql[i] !== "\n") i++;
      current += " ";
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unterminated block comment in SQL input",
        );
      }
      i = end + 2;
      current += " ";
      continue;
    }
    if (c === "(") {
      depth++;
      if (depth > MAX_NESTING_DEPTH) {
        return fail(
          "BOUNDS_EXCEEDED",
          "MAX_NESTING_DEPTH",
          `SQL input exceeds MAX_NESTING_DEPTH (${MAX_NESTING_DEPTH})`,
        );
      }
    } else if (c === ")") {
      // An unmatched closing parenthesis is malformed SQL: refuse it instead
      // of clamping depth back to zero (which would accept unbalanced input).
      if (depth === 0) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unbalanced closing parenthesis in SQL input",
        );
      }
      depth--;
    } else if (c === ";" && depth === 0) {
      statements.push(current);
      current = "";
      i++;
      continue;
    }
    current += c;
    i++;
  }
  if (depth !== 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "unbalanced parentheses in SQL input",
    );
  }
  if (current.trim().length > 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "trailing garbage after the final SQL statement",
    );
  }
  const trimmed = statements.map((s) => s.trim()).filter((s) => s.length > 0);
  if (trimmed.length === 0) {
    return fail("MALFORMED_ONTOLOGY", "sql", "empty or comment-only SQL input");
  }
  return ok(trimmed);
}

/**
 * If a dollar-quote tag (`$$` or `$tag$`) starts at `i`, return the full tag
 * text; otherwise return `undefined`.
 */
function matchDollarTag(sql: string, i: number): string | undefined {
  if (sql[i] !== "$") return undefined;
  if (sql[i + 1] === "$") return "$$";
  const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(sql.slice(i, i + 129));
  return match === null ? undefined : match[0];
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Token {
  readonly kind: "word" | "string" | "punct" | "dollar" | "other";
  readonly text: string;
  readonly upper: string;
  /** Dollar-quoted body text; carried for body scanning, never echoed. */
  readonly body?: string;
}

/**
 * Tokenize one SQL statement or routine body. `--` line comments and
 * `/* ... `*`/` block comments are skipped (outside literals and dollar-quoted
 * blocks) so a comment can never be tokenized as a table-touching clause.
 * Dollar-quoted blocks become a single `dollar` token carrying the raw body
 * text; literal contents are dropped. When `dropDollarBodies` is true (body
 * scanning) the dollar contents are skipped entirely.
 */
function tokenize(
  statement: string,
  dropDollarBodies: boolean,
  clock: DecodeClock,
): Result<Token[]> {
  const tokens: Token[] = [];
  let i = 0;
  let ticks = 0;
  const len = statement.length;
  while (i < len) {
    ticks++;
    if (budgetCheckDue(ticks)) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
    }
    const c = statement[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i++;
      continue;
    }
    if (c === "-" && statement[i + 1] === "-") {
      // Line comment: skipped entirely so its text is never tokenized as a
      // table-touching clause or echoed anywhere.
      while (i < len && statement[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && statement[i + 1] === "*") {
      const end = statement.indexOf("*/", i + 2);
      if (end === -1) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unterminated block comment in SQL statement",
        );
      }
      i = end + 2;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      for (;;) {
        if (j >= len) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated string literal in SQL statement",
          );
        }
        if (statement[j] === "'") {
          if (statement[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      // Literal contents are dropped here and never echoed anywhere.
      tokens.push({ kind: "string", text: "", upper: "" });
      i = j + 1;
      continue;
    }
    if (c === "$") {
      const tag = matchDollarTag(statement, i);
      if (tag !== undefined) {
        const close = statement.indexOf(tag, i + tag.length);
        if (close === -1) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated dollar-quoted block in SQL statement",
          );
        }
        const body = statement.slice(i + tag.length, close);
        tokens.push({
          kind: "dollar",
          text: "",
          upper: "",
          ...(dropDollarBodies ? {} : { body }),
        });
        i = close + tag.length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_]/.test(statement[j])) j++;
      const text = statement.slice(i, j);
      tokens.push({ kind: "word", text, upper: text.toUpperCase() });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < len && /[0-9]/.test(statement[j])) j++;
      tokens.push({ kind: "word", text: statement.slice(i, j), upper: "" });
      i = j;
      continue;
    }
    if (c === "(" || c === ")" || c === "," || c === ".") {
      tokens.push({ kind: "punct", text: c, upper: c });
      i++;
      continue;
    }
    // Operators and other symbols: kept as opaque tokens so DEFAULT / type
    // modifiers can consume them; refused where a plain word is required.
    tokens.push({ kind: "other", text: c, upper: "" });
    i++;
  }
  return ok(tokens);
}

function isWord(t: Token | undefined): t is Token & { kind: "word" } {
  return t !== undefined && t.kind === "word";
}

function isPunct(t: Token | undefined, text: string): boolean {
  return t !== undefined && t.kind === "punct" && t.text === text;
}

/** Validate one identifier component; refusal never echoes the identifier. */
function checkIdentifier(word: string): Result<null> {
  if (!NAME_RE.test(word)) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "invalid identifier in routine definition (must match [A-Za-z][A-Za-z0-9_]{0,62})",
    );
  }
  return ok(null);
}

// ---------------------------------------------------------------------------
// Signature parsing
// ---------------------------------------------------------------------------

interface RoutineHeader {
  readonly name: string;
  readonly kind: "function" | "procedure";
  readonly parameters: readonly StoredProcedureParameter[];
  readonly body: string | undefined;
}

/**
 * Parse one tokenized `CREATE [OR REPLACE] FUNCTION | PROCEDURE` statement
 * into its signature. Parameter mode keywords, names, and normalized types
 * are extracted; DEFAULT expressions are skipped without echoing.
 */
function parseRoutineHeader(
  tokens: readonly Token[],
  clock: DecodeClock,
): Result<RoutineHeader> {
  let i = 0;
  const expectWord = (upper: string): Result<null> => {
    if (!isWord(tokens[i]) || tokens[i].upper !== upper) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected keyword ${upper} in routine header`,
      );
    }
    i++;
    return ok(null);
  };
  const expectPunct = (text: string): Result<null> => {
    if (!isPunct(tokens[i], text)) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected "${text}" in routine header`,
      );
    }
    i++;
    return ok(null);
  };

  const create = expectWord("CREATE");
  if (!create.success) return create;
  if (isWord(tokens[i]) && tokens[i].upper === "OR") {
    i++;
    const replace = expectWord("REPLACE");
    if (!replace.success) return replace;
  }
  let kind: "function" | "procedure";
  if (isWord(tokens[i]) && tokens[i].upper === "FUNCTION") {
    kind = "function";
    i++;
  } else if (isWord(tokens[i]) && tokens[i].upper === "PROCEDURE") {
    kind = "procedure";
    i++;
  } else {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      "only CREATE [OR REPLACE] FUNCTION | PROCEDURE statements are supported",
    );
  }

  // Routine name: optional schema prefix, unquoted identifiers only.
  if (!isWord(tokens[i])) {
    return fail("MALFORMED_ONTOLOGY", "sql", "missing routine name");
  }
  const check = checkIdentifier(tokens[i].text);
  if (!check.success) return check;
  let name = tokens[i].text;
  i++;
  if (isPunct(tokens[i], ".")) {
    i++;
    if (!isWord(tokens[i])) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "missing routine name after schema prefix",
      );
    }
    const nameCheck = checkIdentifier(tokens[i].text);
    if (!nameCheck.success) return nameCheck;
    name = tokens[i].text;
    i++;
  }

  const open = expectPunct("(");
  if (!open.success) return open;

  const parameters: StoredProcedureParameter[] = [];
  if (!isPunct(tokens[i], ")")) {
    for (;;) {
      // The parameter loop is short (bounded by MAX_ROUTINE_PARAMS), so the
      // budget is checked on every iteration.
      const paramBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!paramBudget.success) return paramBudget;
      // Mode keyword (optional).
      if (isWord(tokens[i]) && PARAM_MODES.has(tokens[i].upper)) i++;
      // Parameter name (required for a signature-only proposal).
      if (!isWord(tokens[i])) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "routine parameter must be a named parameter (name followed by type)",
        );
      }
      const nameIsParameter =
        isWord(tokens[i + 1]) || isPunct(tokens[i + 1], ".");
      if (!nameIsParameter) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "routine parameter must be a named parameter (name followed by type)",
        );
      }
      const paramNameCheck = checkIdentifier(tokens[i].text);
      if (!paramNameCheck.success) return paramNameCheck;
      const paramName = tokens[i].text;
      i++;

      // Normalized type: words joined by dots; typmod / array modifiers are
      // consumed and dropped; DEFAULT expressions are skipped without echo.
      let type = "";
      let depth = 0;
      let inDefault = false;
      let typeTicks = 0;
      for (;;) {
        // A DEFAULT expression can be long: re-check the budget periodically
        // inside the type/DEFAULT consumption loop.
        typeTicks++;
        if (budgetCheckDue(typeTicks)) {
          const typeBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
          if (!typeBudget.success) return typeBudget;
        }
        const t = tokens[i];
        if (t === undefined) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated parameter list",
          );
        }
        if (depth === 0 && t.kind === "punct" && t.text === ",") break;
        if (depth === 0 && t.kind === "punct" && t.text === ")") break;
        if (t.kind === "word") {
          if (!inDefault && depth === 0 && t.upper === "DEFAULT") {
            inDefault = true;
            i++;
            continue;
          }
          if (!inDefault) {
            if (depth === 0) {
              const partCheck = checkIdentifier(t.text);
              if (!partCheck.success) return partCheck;
              type = type.length === 0 ? t.text : `${type}.${t.text}`;
            }
            // Words inside a typmod group (e.g. NUMERIC(10, 2)) are dropped.
          }
          i++;
          continue;
        }
        if (t.kind === "punct") {
          if (t.text === "(") {
            depth++;
            i++;
            continue;
          }
          if (t.text === ")") {
            depth = Math.max(0, depth - 1);
            i++;
            continue;
          }
          if (depth > 0) {
            // Typmod interior (e.g. NUMERIC(10, 2)): consumed and dropped.
            i++;
            continue;
          }
          if (!inDefault && t.text === "." && depth === 0) {
            i++;
            continue;
          }
          if (!inDefault && (t.text === "[" || t.text === "]") && depth === 0) {
            // Array type modifiers (`TEXT[]`): consumed and dropped.
            i++;
            continue;
          }
          if (inDefault) {
            i++;
            continue;
          }
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unexpected token in parameter type",
          );
        }
        if (t.kind === "other" && (t.text === "[" || t.text === "]")) {
          // Array type modifiers (`TEXT[]`) tokenize as opaque symbols;
          // consumed and dropped, never echoed.
          i++;
          continue;
        }
        if (inDefault) {
          i++;
          continue;
        }
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected token in parameter type",
        );
      }
      if (type.length === 0) {
        return fail("MALFORMED_ONTOLOGY", "sql", "missing parameter type");
      }
      parameters.push({ name: paramName, type });
      if (parameters.length > MAX_ROUTINE_PARAMS) {
        return fail(
          "BOUNDS_EXCEEDED",
          "MAX_ROUTINE_PARAMS",
          `routine exceeds MAX_ROUTINE_PARAMS (${MAX_ROUTINE_PARAMS})`,
        );
      }
      if (isPunct(tokens[i], ",")) {
        i++;
        continue;
      }
      break;
    }
  }
  const close = expectPunct(")");
  if (!close.success) return close;

  // Routine body: the parser must consume a complete routine header and
  // exactly ONE dollar-quoted body, with no tokens after it. Arbitrary
  // trailing tokens (including a second dollar-quoted block) are refused
  // rather than ignored. Body contents are carried for table scanning only
  // and are never echoed.
  const malformed = (message: string) =>
    fail("MALFORMED_ONTOLOGY", "sql", message);
  const wordIs = (index: number, word: string): boolean =>
    index < tokens.length &&
    isWord(tokens[index]) &&
    tokens[index].upper === word;
  const skipBalanced = (): boolean => {
    if (i >= tokens.length || !isPunct(tokens[i], "(")) return false;
    let depth = 0;
    for (; i < tokens.length; i++) {
      if (isPunct(tokens[i], "(")) depth++;
      else if (isPunct(tokens[i], ")")) {
        depth--;
        if (depth === 0) {
          i++;
          return true;
        }
      }
    }
    return false;
  };
  while (i < tokens.length && !wordIs(i, "AS")) {
    const u = isWord(tokens[i]) ? tokens[i].upper : "";
    if (
      u === "WINDOW" ||
      u === "IMMUTABLE" ||
      u === "STABLE" ||
      u === "VOLATILE" ||
      u === "STRICT" ||
      u === "LEAKPROOF"
    ) {
      i++;
      continue;
    }
    if (u === "NOT" && wordIs(i + 1, "LEAKPROOF")) {
      i += 2;
      continue;
    }
    if (u === "LANGUAGE" || u === "SUPPORT" || u === "COST" || u === "ROWS") {
      if (
        i + 1 >= tokens.length ||
        tokens[i + 1].kind === "dollar" ||
        wordIs(i + 1, "AS")
      ) {
        return malformed("unrecognized token in routine header");
      }
      i += 2;
      if (u === "SUPPORT") {
        while (isPunct(tokens[i], ".") && isWord(tokens[i + 1])) i += 2;
      }
      continue;
    }
    if (
      u === "CALLED" &&
      wordIs(i + 1, "ON") &&
      wordIs(i + 2, "NULL") &&
      wordIs(i + 3, "INPUT")
    ) {
      i += 4;
      continue;
    }
    if (
      u === "RETURNS" &&
      wordIs(i + 1, "NULL") &&
      wordIs(i + 2, "ON") &&
      wordIs(i + 3, "NULL") &&
      wordIs(i + 4, "INPUT")
    ) {
      i += 5;
      continue;
    }
    if (u === "EXTERNAL") {
      if (!wordIs(i + 1, "SECURITY")) {
        return malformed("unrecognized token in routine header");
      }
      i++;
    }
    if (
      wordIs(i, "SECURITY") &&
      (wordIs(i + 1, "INVOKER") || wordIs(i + 1, "DEFINER"))
    ) {
      i += 2;
      continue;
    }
    if (
      u === "PARALLEL" &&
      (wordIs(i + 1, "UNSAFE") ||
        wordIs(i + 1, "RESTRICTED") ||
        wordIs(i + 1, "SAFE"))
    ) {
      i += 2;
      continue;
    }
    if (u === "TRANSFORM") {
      const forType = (): boolean =>
        wordIs(i, "FOR") && wordIs(i + 1, "TYPE") && isWord(tokens[i + 2]);
      i++;
      if (!forType()) return malformed("unrecognized token in routine header");
      i += 3;
      while (isPunct(tokens[i], ",")) {
        i++;
        if (!forType())
          return malformed("unrecognized token in routine header");
        i += 3;
      }
      continue;
    }
    if (u === "SET") {
      i++;
      if (!isWord(tokens[i]))
        return malformed("unrecognized token in routine header");
      i++;
      if (wordIs(i, "FROM") && wordIs(i + 1, "CURRENT")) {
        i += 2;
        continue;
      }
      if (wordIs(i, "TO") || isPunct(tokens[i], "=")) {
        i++;
        if (
          i >= tokens.length ||
          tokens[i].kind === "dollar" ||
          wordIs(i, "AS")
        ) {
          return malformed("unrecognized token in routine header");
        }
        i++;
        continue;
      }
      return malformed("unrecognized token in routine header");
    }
    if (u === "RETURNS" && wordIs(i + 1, "TABLE")) {
      i += 2;
      if (!skipBalanced())
        return malformed("unrecognized token in routine header");
      continue;
    }
    if (u === "RETURNS") {
      i++;
      if (wordIs(i, "SETOF")) i++;
      if (!isWord(tokens[i]))
        return malformed("unrecognized token in routine header");
      i++;
      while (isPunct(tokens[i], ".") && isWord(tokens[i + 1])) i += 2;
      if (isPunct(tokens[i], "(") && !skipBalanced()) {
        return malformed("unrecognized token in routine header");
      }
      while (isPunct(tokens[i], "[")) {
        i++;
        if (!isPunct(tokens[i], "]")) {
          return malformed("unrecognized token in routine header");
        }
        i++;
      }
      continue;
    }
    return malformed("unrecognized token in routine header");
  }
  if (!wordIs(i, "AS")) {
    return malformed("routine body must be introduced by AS");
  }
  i++;
  if (i >= tokens.length || tokens[i].kind !== "dollar") {
    return malformed("routine must contain exactly one dollar-quoted body");
  }
  if (i !== tokens.length - 1) {
    return malformed("unexpected tokens after the routine body");
  }
  const body: string | undefined = tokens[i].body;
  return ok({ name, kind, parameters, body });
}

// ---------------------------------------------------------------------------
// Body table-touch scan
// ---------------------------------------------------------------------------

/**
 * Scan the tokenized routine body for table-touching clauses and collect
 * deduplicated table names only (schema prefix stripped). All other tokens —
 * literals, expressions, comments — are discarded and never echoed.
 */
function collectTouchedTables(
  body: string,
  clock: DecodeClock,
): Result<readonly string[]> {
  const tokensResult = tokenize(body, true, clock);
  if (!tokensResult.success) return tokensResult;
  const tokens = tokensResult.value;
  const tables: string[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let ticks = 0;
  const pushTable = (qualified: readonly string[]): Result<null> => {
    const tableName = qualified[qualified.length - 1];
    const check = checkIdentifier(tableName);
    if (!check.success) return check;
    if (!seen.has(tableName)) {
      seen.add(tableName);
      tables.push(tableName);
      if (tables.length > MAX_TOUCHED_TABLES) {
        return fail(
          "BOUNDS_EXCEEDED",
          "MAX_TOUCHED_TABLES",
          `routine exceeds MAX_TOUCHED_TABLES (${MAX_TOUCHED_TABLES})`,
        );
      }
    }
    return ok(null);
  };
  for (let i = 0; i < tokens.length; i++) {
    ticks++;
    if (budgetCheckDue(ticks)) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
    }
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.text === "(") {
        depth++;
        if (depth > MAX_NESTING_DEPTH) {
          return fail(
            "BOUNDS_EXCEEDED",
            "MAX_NESTING_DEPTH",
            `routine body exceeds MAX_NESTING_DEPTH (${MAX_NESTING_DEPTH})`,
          );
        }
      } else if (t.text === ")") {
        // An unmatched closing parenthesis inside the body is malformed SQL:
        // refuse it instead of clamping depth back to zero.
        if (depth === 0) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unbalanced closing parenthesis in routine body",
          );
        }
        depth--;
      }
      continue;
    }
    if (t.kind !== "word") continue;
    const readIdentifier = (): Result<readonly string[]> => {
      const parts: string[] = [];
      if (!isWord(tokens[i])) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "table-touching clause is missing its table name",
        );
      }
      const firstCheck = checkIdentifier(tokens[i].text);
      if (!firstCheck.success) return firstCheck;
      parts.push(tokens[i].text);
      i++;
      while (isPunct(tokens[i], ".") && isWord(tokens[i + 1])) {
        const partCheck = checkIdentifier(tokens[i + 1].text);
        if (!partCheck.success) return partCheck;
        parts.push(tokens[i + 1].text);
        i += 2;
      }
      return ok(parts);
    };
    // Consume an optional table alias (`AS <name>` or a bare non-keyword
    // word). A malformed `AS` alias is a refusal, never a silent drop.
    const skipAlias = (): Result<null> => {
      if (isWord(tokens[i]) && tokens[i].upper === "AS") {
        if (!isWord(tokens[i + 1])) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "table alias after AS must be an identifier",
          );
        }
        const aliasCheck = checkIdentifier(tokens[i + 1].text);
        if (!aliasCheck.success) return aliasCheck;
        i += 2;
        return ok(null);
      }
      if (isWord(tokens[i]) && !CLAUSE_KEYWORDS.has(tokens[i].upper)) {
        const aliasCheck = checkIdentifier(tokens[i].text);
        if (aliasCheck.success) i++;
        // A bare word that is not a valid identifier is left for the main
        // clause scan, as before.
      }
      return ok(null);
    };
    // After a clause's table: consume an optional alias, then every
    // comma-separated list item as an additional touched table. A detected
    // list that cannot be parsed is refused rather than silently returning
    // an incomplete proposal.
    const readListTail = (): Result<null> => {
      const alias = skipAlias();
      if (!alias.success) return alias;
      while (isPunct(tokens[i], ",")) {
        i++;
        if (!isWord(tokens[i])) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "comma-separated table list item is not a table name",
          );
        }
        const table = readIdentifier();
        if (!table.success) return table;
        const pushed = pushTable(table.value);
        if (!pushed.success) return pushed;
        const aliasResult = skipAlias();
        if (!aliasResult.success) return aliasResult;
      }
      // Leave `i` on the last consumed token: the main loop's increment
      // advances past exactly one token per `continue`, so the next
      // unconsumed token (e.g. JOIN, WHERE) is processed, not skipped.
      i--;
      return ok(null);
    };
    const upper = t.upper;
    if (upper === "FROM") {
      // Handled together with DELETE FROM below; bare FROM is a table source.
      if (
        i > 0 &&
        tokens[i - 1].kind === "word" &&
        tokens[i - 1].upper === "DELETE"
      ) {
        continue;
      }
      i++;
      const table = readIdentifier();
      if (!table.success) return table;
      const pushed = pushTable(table.value);
      if (!pushed.success) return pushed;
      const fromTail = readListTail();
      if (!fromTail.success) return fromTail;
      continue;
    }
    if (upper === "JOIN") {
      i++;
      const table = readIdentifier();
      if (!table.success) return table;
      const pushed = pushTable(table.value);
      if (!pushed.success) return pushed;
      const joinTail = readListTail();
      if (!joinTail.success) return joinTail;
      continue;
    }
    if (
      (upper === "UPDATE" ||
        upper === "INSERT" ||
        upper === "DELETE" ||
        upper === "MERGE" ||
        upper === "TRUNCATE") &&
      !(
        upper === "UPDATE" &&
        i > 0 &&
        isWord(tokens[i - 1]) &&
        tokens[i - 1].upper === "DO"
      )
    ) {
      let j = i + 1;
      if (upper !== "UPDATE" && isWord(tokens[j]) && tokens[j].upper === "INTO")
        j++;
      if (
        upper === "TRUNCATE" &&
        isWord(tokens[j]) &&
        tokens[j].upper === "TABLE"
      )
        j++;
      if (
        upper === "DELETE" &&
        !(isWord(tokens[j]) && tokens[j].upper === "FROM")
      ) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "DELETE must be followed by FROM <table>",
        );
      }
      // DELETE's table follows the FROM keyword; the other verbs name the
      // table directly after INTO (when present).
      i = upper === "DELETE" ? j + 1 : j;
      if (
        isWord(tokens[i]) &&
        (tokens[i].upper === "SET" ||
          tokens[i].upper === "WHERE" ||
          tokens[i].upper === "VALUES" ||
          tokens[i].upper === "USING" ||
          tokens[i].upper === "SELECT" ||
          tokens[i].upper === "ON")
      ) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          upper === "DELETE"
            ? "DELETE must be followed by FROM <table>"
            : `${upper} must name a target table`,
        );
      }
      const table = readIdentifier();
      if (!table.success) return table;
      const pushed = pushTable(table.value);
      if (!pushed.success) return pushed;
      const verbTail = readListTail();
      if (!verbTail.success) return verbTail;
      continue;
    }
    // Any other body word is discarded.
  }
  // The body scan must end at parenthesis depth zero: a `(` opened inside
  // the dollar-quoted body is invisible to the statement splitter (the block
  // is copied verbatim), so the body scanner is the only guard against an
  // unbalanced routine body.
  if (depth !== 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "unbalanced parentheses in routine body",
    );
  }
  return ok([...tables].sort(compareCodePoint));
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Extract deterministic, signature-only routine proposals from untrusted SQL
 * routine DDL. Every failure is a typed `err(OntologyCodecError)` refusal —
 * never a thrown exception, never a partial success, never an echo of a
 * routine body, literal, comment, or sample value.
 */
export function extractStoredProcedureProposals(
  source: string,
  sql: string,
  options?: ExtractStoredProcedureOptions,
): Result<readonly StoredProcedureProposal[]> {
  const optionsResult = readExtractStoredProcedureOptions(options);
  if (!optionsResult.success) return optionsResult;
  const { now } = optionsResult.value;

  if (typeof source !== "string" || source.length === 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "source",
      "source must be a non-empty string",
    );
  }
  if (source.includes("\0")) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "source",
      "source must not contain NUL bytes",
    );
  }
  if (source.length > MAX_STRING_LENGTH) {
    return fail(
      "BOUNDS_EXCEEDED",
      "MAX_STRING_LENGTH",
      `source exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
    );
  }
  if (typeof sql !== "string") {
    return fail("MALFORMED_ONTOLOGY", "sql", "sql must be a string");
  }
  if (sql.includes("\0")) {
    return fail("MALFORMED_ONTOLOGY", "sql", "sql must not contain NUL bytes");
  }
  const byteLength = utf8ByteLengthBounded(sql, MAX_DISCOVERY_SOURCE_BYTES);
  if (byteLength > MAX_DISCOVERY_SOURCE_BYTES) {
    return fail(
      "BOUNDS_EXCEEDED",
      "MAX_DISCOVERY_SOURCE_BYTES",
      `sql exceeds MAX_DISCOVERY_SOURCE_BYTES (${MAX_DISCOVERY_SOURCE_BYTES})`,
    );
  }

  const clockResult = buildClock(now ?? Date.now);
  if (!clockResult.success) return clockResult;
  const clock: DecodeClock = clockResult.value;
  const budgetCheck = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!budgetCheck.success) return budgetCheck;

  const splitResult = stripCommentsAndSplit(sql, clock);
  if (!splitResult.success) return splitResult;
  const statements = splitResult.value;

  const proposals: StoredProcedureProposal[] = [];
  const names = new Set<string>();
  for (const statement of statements) {
    const perStatementBudget = checkBudget(
      clock,
      MAX_PARSE_BUDGET_MS,
      "timeout",
    );
    if (!perStatementBudget.success) return perStatementBudget;
    const tokensResult = tokenize(statement, false, clock);
    if (!tokensResult.success) return tokensResult;
    const postTokenBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!postTokenBudget.success) return postTokenBudget;
    const header = parseRoutineHeader(tokensResult.value, clock);
    if (!header.success) return header;
    const { name, kind, parameters, body } = header.value;
    if (body === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "routine body must be a dollar-quoted block",
      );
    }
    const bodyBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!bodyBudget.success) return bodyBudget;
    const tablesResult = collectTouchedTables(body, clock);
    if (!tablesResult.success) return tablesResult;
    if (names.has(name)) {
      return fail(
        "DUPLICATE_NAME",
        "routines",
        `duplicate routine name in SQL input`,
      );
    }
    names.add(name);
    proposals.push({
      name,
      kind,
      parameters,
      tables_touched: tablesResult.value,
      status: "pending",
      provenance: { source, path: `routine/${name}` },
    });
    if (proposals.length > MAX_PROPOSALS) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_PROPOSALS",
        `SQL input exceeds MAX_PROPOSALS (${MAX_PROPOSALS})`,
      );
    }
  }
  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!finalBudget.success) return finalBudget;

  return ok([...proposals].sort((a, b) => compareCodePoint(a.name, b.name)));
}

// ---------------------------------------------------------------------------
// Review serializer
// ---------------------------------------------------------------------------

/**
 * Serialise routine proposals into the deterministic, code-point-sorted review
 * JSON at `.architecture/ontology.discovery-review.json`. The output never
 * contains routine bodies, literals, comments, or sample values, and never
 * mutates `.architecture/ontology.yaml`.
 */
export function serializeStoredProcedureProposalReview(
  proposals: readonly StoredProcedureProposal[],
): Result<string> {
  const document: StoredProcedureReviewDocument = {
    schema_version: "1.0",
    target: LINK_PROPOSAL_REVIEW_TARGET,
    data_only_notice: DISCOVERY_DATA_ONLY_NOTICE,
    proposals: proposals.map((proposal) => ({
      name: proposal.name,
      kind: proposal.kind,
      parameters: proposal.parameters.map((parameter) => ({
        name: parameter.name,
        type: parameter.type,
      })),
      tables_touched: [...proposal.tables_touched],
      status: proposal.status,
      provenance: {
        source: proposal.provenance.source,
        path: proposal.provenance.path,
      },
    })),
  };
  return ok(serializeBriefJson(document));
}
