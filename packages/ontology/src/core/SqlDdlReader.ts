// packages/ontology/src/core/SqlDdlReader.ts
//
// Pure, environment-agnostic reader for a bounded SQL DDL subset producing a
// `SchemaSnapshot`. ZERO `node:*`, filesystem, or network imports — every
// failure path returns a typed `err(OntologyCodecError(...))` refusal and no
// DEFAULT expression, comment, or data-row token is ever echoed in the
// snapshot or in an error message.

import {
  err,
  ok,
  OntologyCodecError,
  type OntologyCodecErrorCode,
  type Result,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_STRING_LENGTH,
  safeEcho,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  MAX_COLUMNS_PER_TABLE,
  MAX_DISCOVERY_TABLES,
  MAX_PARSE_BUDGET_MS,
  refusePollutingOwnKeys,
  type DecodeClock,
  type SchemaColumn,
  type SchemaForeignKey,
  type SchemaSnapshot,
  type SchemaTable,
} from "./LinkProposals.js";

/** Hard cap on input files accepted by the Node adapter for one snapshot. */
export const MAX_DISCOVERY_FILES = 32;

/** Hard cap on raw UTF-8 bytes of SQL accepted for one snapshot. */
export const MAX_DISCOVERY_SOURCE_BYTES = 1_048_576;

/** Table/column identifier grammar (same shape as the ontology identifier). */
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** Injected options for `parseSqlDdlToSchemaSnapshot`. */
export interface ParseSqlDdlOptions {
  /** Injected clock used to enforce `MAX_PARSE_BUDGET_MS`. */
  readonly now?: () => number;
  /** When true, a `now` function MUST be provided. */
  readonly useCustomClock?: boolean;
}

/** Validate the untrusted `options` bag of `parseSqlDdlToSchemaSnapshot`. */
export function readParseSqlDdlOptions(
  options: unknown,
): Result<ParseSqlDdlOptions> {
  if (options === undefined) return ok({});
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        `options must be a plain object, not ${
          options === null
            ? "null"
            : Array.isArray(options)
              ? "an array"
              : typeof options
        }`,
      ),
    );
  }
  const polluting = refusePollutingOwnKeys(options, "options");
  if (!polluting.success) return polluting;
  const bag = options as object;
  let now: unknown;
  let useCustomClock: unknown;
  for (const key of ["now", "useCustomClock"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "options",
          `reflection threw while reading "${key}" at options (hostile Proxy trap)`,
        ),
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "options",
          `field "${key}" of options is an accessor (getters are never invoked)`,
        ),
      );
    }
    if (key === "now") now = desc.value;
    else useCustomClock = desc.value;
  }
  if (now !== undefined && typeof now !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options.now must be a function clock when provided",
      ),
    );
  }
  if (useCustomClock !== undefined) {
    if (typeof useCustomClock !== "boolean") {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          "useCustomClock",
          "options.useCustomClock must be a boolean",
        ),
      );
    }
    if (useCustomClock && typeof now !== "function") {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          "now",
          "options.now must be a function clock when useCustomClock is enabled",
        ),
      );
    }
  }
  return ok({
    now: now as (() => number) | undefined,
    useCustomClock: useCustomClock as boolean | undefined,
  });
}

function fail(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): Result<never> {
  return err(new OntologyCodecError(code, path, message));
}

// ---------------------------------------------------------------------------
// Bounded UTF-8 byte-length scan (non-allocating, early exit)
// ---------------------------------------------------------------------------

/**
 * Compute the UTF-8 byte length of `text`, stopping as soon as the running
 * count exceeds `limit`. Never encodes or copies the full string.
 */
export function utf8ByteLengthBounded(text: string, limit: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++; // skip the low surrogate of the pair
      } else {
        // Unpaired high surrogate: its UTF-8 encoding is the 3-byte
        // replacement character (U+FFFD), not a 4-byte pair.
        bytes += 3;
      }
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Comment stripping + statement splitting (one bounded scan)
// ---------------------------------------------------------------------------

/**
 * Strip `--` line comments and `/* ... `*`/` block comments (recognized only
 * outside single-quoted literals, honoring doubled-quote escapes) and split
 * the input on top-level `;` separators.
 */
function stripCommentsAndSplit(sql: string): Result<string[]> {
  const statements: string[] = [];
  let current = "";
  let depth = 0;
  let i = 0;
  const len = sql.length;
  while (i < len) {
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
      current += sql.slice(i, j + 1);
      i = j + 1;
      continue;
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
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      statements.push(current);
      current = "";
      i++;
      continue;
    }
    current += c;
    i++;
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

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Token {
  readonly kind: "word" | "string" | "punct" | "other";
  readonly text: string;
  readonly upper: string;
}

function tokenize(statement: string): Result<Token[]> {
  const tokens: Token[] = [];
  let i = 0;
  const len = statement.length;
  while (i < len) {
    const c = statement[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f") {
      i++;
      continue;
    }
    if (c === "'") {
      let value = "";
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
            value += "'";
            j += 2;
            continue;
          }
          break;
        }
        value += statement[j];
        j++;
      }
      // Literal contents are dropped here and never echoed anywhere.
      tokens.push({ kind: "string", text: value, upper: "" });
      i = j + 1;
      continue;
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
      const text = statement.slice(i, j);
      tokens.push({ kind: "word", text, upper: text });
      i = j;
      continue;
    }
    if (c === "(" || c === ")" || c === "," || c === ".") {
      tokens.push({ kind: "punct", text: c, upper: c });
      i++;
      continue;
    }
    // Operators and other symbols inside DEFAULT expressions: kept as opaque
    // tokens so the DEFAULT skip can consume them; refused anywhere else.
    tokens.push({ kind: "other", text: c, upper: "" });
    i++;
  }
  return ok(tokens);
}

// ---------------------------------------------------------------------------
// Recursive-descent CREATE TABLE subset parser
// ---------------------------------------------------------------------------

const CLAUSE_STOP_WORDS: ReadonlySet<string> = new Set([
  "NOT",
  "NULL",
  "PRIMARY",
  "UNIQUE",
  "DEFAULT",
  "REFERENCES",
  "CONSTRAINT",
  "CHECK",
]);

class TokenStream {
  readonly tokens: readonly Token[];
  pos = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  peek(): Token | undefined {
    return this.pos < this.tokens.length ? this.tokens[this.pos] : undefined;
  }

  next(): Token | undefined {
    const t = this.peek();
    if (t !== undefined) this.pos++;
    return t;
  }

  expectWord(upper: string, context: string): Result<Token> {
    const t = this.next();
    if (t === undefined || t.kind !== "word" || t.upper !== upper) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected keyword ${upper} in ${context}`,
      );
    }
    return ok(t);
  }

  expectPunct(text: string, context: string): Result<Token> {
    const t = this.next();
    if (t === undefined || t.kind !== "punct" || t.text !== text) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected "${text}" in ${context}`,
      );
    }
    return ok(t);
  }
}

function readQualifiedName(
  stream: TokenStream,
  context: string,
): Result<string> {
  const first = stream.next();
  if (first === undefined || first.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", `expected a name in ${context}`);
  }
  let name = first.text;
  const dot = stream.peek();
  if (dot !== undefined && dot.kind === "punct" && dot.text === ".") {
    stream.next();
    const second = stream.next();
    if (second === undefined || second.kind !== "word") {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected a name after "." in ${context}`,
      );
    }
    name = second.text; // schema prefix is stripped
  }
  if (!NAME_RE.test(name)) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      `name at ${context} fails ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
    );
  }
  return ok(name);
}

/**
 * Read a single unqualified identifier. Qualified names (`a.b`) are outside
 * the supported column grammar, so a dot is refused with a typed error
 * instead of silently keeping only the final name segment.
 */
function readUnqualifiedName(
  stream: TokenStream,
  context: string,
): Result<string> {
  const first = stream.next();
  if (first === undefined || first.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", `expected a name in ${context}`);
  }
  const dot = stream.peek();
  if (dot !== undefined && dot.kind === "punct" && dot.text === ".") {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      `qualified column names are outside the supported DDL subset at ${context}`,
    );
  }
  if (!NAME_RE.test(first.text)) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      `name at ${context} fails ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
    );
  }
  return ok(first.text);
}

function refuseUnsupportedClause(clause: string): Result<never> {
  return fail(
    "UNSUPPORTED_TYPE",
    "sql",
    `clause ${clause} is not representable in SchemaSnapshot and is refused (never silently dropped)`,
  );
}

/** Skip a balanced `DEFAULT <expr>` and discard it without echoing it. */
function skipDefaultExpression(stream: TokenStream): Result<null> {
  let depth = 0;
  let consumed = 0;
  for (;;) {
    const t = stream.peek();
    if (t === undefined) {
      return depth === 0
        ? fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unexpected end of statement in DEFAULT expression",
          )
        : fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unbalanced parentheses in DEFAULT expression",
          );
    }
    if (t.kind === "punct") {
      if (t.text === "(") {
        depth++;
        consumed++;
        stream.next();
        continue;
      }
      if (t.text === ")") {
        if (depth === 0) break;
        depth--;
        consumed++;
        stream.next();
        continue;
      }
      if (t.text === "," && depth === 0) break;
      consumed++;
      stream.next();
      continue;
    }
    if (t.kind === "string") {
      consumed++;
      stream.next(); // quoted literal dropped, never echoed
      continue;
    }
    if (t.kind === "other") {
      consumed++;
      stream.next(); // operator inside the DEFAULT expression, dropped
      continue;
    }
    if (depth === 0 && CLAUSE_STOP_WORDS.has(t.upper)) break;
    consumed++;
    stream.next();
  }
  if (consumed === 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "DEFAULT must be followed by an expression",
    );
  }
  if (depth !== 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "unbalanced parentheses in DEFAULT expression",
    );
  }
  return ok(null);
}

function parseColumnList(
  stream: TokenStream,
  context: string,
): Result<string[]> {
  const columns: string[] = [];
  stream.next(); // consume "("
  for (;;) {
    const t = stream.next();
    if (t === undefined || t.kind !== "word") {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected a column name in ${context}`,
      );
    }
    if (!NAME_RE.test(t.text)) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `column name at ${context} fails ^[A-Za-z][A-Za-z0-9_]{0,62}$`,
      );
    }
    columns.push(t.text);
    const sep = stream.next();
    if (sep === undefined || sep.kind !== "punct") {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected "," or ")" in ${context}`,
      );
    }
    if (sep.text === ")") break;
    if (sep.text !== ",") {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `expected "," or ")" in ${context}`,
      );
    }
  }
  return ok(columns);
}

/** Refuse `ON DELETE ...` / `ON UPDATE ...` referential actions. */
function refuseReferentialAction(stream: TokenStream): Result<null> {
  const t = stream.peek();
  if (t !== undefined && t.kind === "word" && t.upper === "ON") {
    return refuseUnsupportedClause("ON DELETE / ON UPDATE");
  }
  return ok(null);
}

interface ParsedTable {
  readonly table: SchemaTable;
}

function parseCreateTableStatement(
  stream: TokenStream,
  clock: DecodeClock,
): Result<ParsedTable> {
  const create = stream.next();
  if (create === undefined || create.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", "empty SQL statement");
  }
  if (create.upper !== "CREATE") {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      `statement keyword ${safeEcho(create.upper)} is outside the CREATE TABLE subset`,
    );
  }
  const tableKw = stream.next();
  if (tableKw === undefined || tableKw.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", "expected TABLE after CREATE");
  }
  if (tableKw.upper !== "TABLE") {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      `CREATE ${safeEcho(tableKw.upper)} is outside the supported CREATE TABLE subset`,
    );
  }
  const ifNotExists = stream.peek();
  if (
    ifNotExists !== undefined &&
    ifNotExists.kind === "word" &&
    ifNotExists.upper === "IF"
  ) {
    stream.next();
    const notRes = stream.expectWord("NOT", "IF NOT EXISTS");
    if (!notRes.success) return notRes;
    const existsRes = stream.expectWord("EXISTS", "IF NOT EXISTS");
    if (!existsRes.success) return existsRes;
  }
  const nameRes = readQualifiedName(stream, "CREATE TABLE");
  if (!nameRes.success) return nameRes;
  const tableName = nameRes.value;
  const openRes = stream.expectPunct("(", "CREATE TABLE");
  if (!openRes.success) return openRes;

  const columns: SchemaColumn[] = [];
  const columnNames = new Set<string>();
  const foreignKeys: SchemaForeignKey[] = [];
  let primaryKey: string[] | undefined;

  // True while the next token must start a column or constraint item: right
  // after `(` and right after each `,`.
  let expectItem = true;
  for (;;) {
    const bodyBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!bodyBudget.success) return bodyBudget;
    const t = stream.peek();
    if (t === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "unterminated CREATE TABLE body",
      );
    }
    if (t.kind === "punct" && t.text === ")") {
      if (expectItem) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "CREATE TABLE body has a missing column or constraint before ')'",
        );
      }
      stream.next();
      break;
    }
    if (t.kind === "punct" && t.text === ",") {
      if (expectItem) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "CREATE TABLE body has an empty item before ','",
        );
      }
      stream.next();
      expectItem = true;
      continue;
    }
    if (t.kind !== "word") {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "unexpected token in CREATE TABLE body",
      );
    }
    if (!expectItem) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "CREATE TABLE body items must be separated by ','",
      );
    }
    expectItem = false;

    // Table-level constraints.
    if (t.upper === "PRIMARY") {
      stream.next();
      const keyRes = stream.expectWord(
        "KEY",
        "table-level PRIMARY KEY constraint",
      );
      if (!keyRes.success) return keyRes;
      if (primaryKey !== undefined) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "multiple PRIMARY KEY clauses in one table",
        );
      }
      const colsRes = parseColumnList(
        stream,
        "table-level PRIMARY KEY constraint",
      );
      if (!colsRes.success) return colsRes;
      primaryKey = colsRes.value;
      const onRes = refuseReferentialAction(stream);
      if (!onRes.success) return onRes;
      continue;
    }
    if (t.upper === "FOREIGN") {
      stream.next();
      const keyRes = stream.expectWord(
        "KEY",
        "table-level FOREIGN KEY constraint",
      );
      if (!keyRes.success) return keyRes;
      const colsRes = parseColumnList(stream, "FOREIGN KEY constraint");
      if (!colsRes.success) return colsRes;
      if (colsRes.value.length !== 1) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "FOREIGN KEY must name exactly one column in the supported subset",
        );
      }
      const refRes = stream.expectWord("REFERENCES", "FOREIGN KEY constraint");
      if (!refRes.success) return refRes;
      const tableRes = readQualifiedName(stream, "REFERENCES clause");
      if (!tableRes.success) return tableRes;
      const colRes = parseColumnList(stream, "REFERENCES clause");
      if (!colRes.success) return colRes;
      if (colRes.value.length !== 1) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "REFERENCES must name exactly one column in the supported subset",
        );
      }
      foreignKeys.push({
        from_column: colsRes.value[0],
        to_table: tableRes.value,
        to_column: colRes.value[0],
      });
      const onRes = refuseReferentialAction(stream);
      if (!onRes.success) return onRes;
      continue;
    }
    if (t.upper === "CONSTRAINT") {
      stream.next();
      const nameTok = stream.next();
      if (nameTok === undefined || nameTok.kind !== "word") {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "expected a constraint name after CONSTRAINT",
        );
      }
      const body = stream.peek();
      if (body === undefined || body.kind !== "word") {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          `constraint "${nameTok.text}" has no supported PRIMARY KEY or FOREIGN KEY body`,
        );
      }
      if (body.upper !== "PRIMARY" && body.upper !== "FOREIGN") {
        return refuseUnsupportedClause(
          `CONSTRAINT ${nameTok.text} ${body.upper}`,
        );
      }
      expectItem = true; // the body keyword is the same item
      continue; // named constraint body handled on the next loop iteration
    }
    if (t.upper === "UNIQUE") {
      return refuseUnsupportedClause("table-level UNIQUE");
    }
    if (t.upper === "CHECK") {
      return refuseUnsupportedClause("CHECK");
    }

    // Column definition.
    const colRes = readUnqualifiedName(stream, "column definition");
    if (!colRes.success) return colRes;
    const columnName = colRes.value;
    if (columnNames.has(columnName)) {
      return fail(
        "DUPLICATE_NAME",
        "sql",
        `duplicate column name "${columnName}" in table "${tableName}"`,
      );
    }

    // Type spec: consume tokens until a constraint keyword or item separator.
    let typeText = "";
    let parenDepth = 0;
    for (;;) {
      const tok = stream.peek();
      if (tok === undefined) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected end of statement inside column definition",
        );
      }
      if (parenDepth === 0) {
        if (tok.kind === "punct") {
          if (tok.text === "," || tok.text === ")") break;
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            `unexpected "${tok.text}" in column type specification`,
          );
        }
        if (tok.kind === "word" && CLAUSE_STOP_WORDS.has(tok.upper)) break;
        if (tok.kind === "other") {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unexpected character in column type specification",
          );
        }
      } else if (tok.kind === "punct") {
        if (tok.text === "(") parenDepth++;
        else if (tok.text === ")") {
          parenDepth--;
          if (parenDepth < 0) {
            return fail(
              "MALFORMED_ONTOLOGY",
              "sql",
              "unbalanced parentheses in column type",
            );
          }
        }
      } else {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected token in column type specification",
        );
      }
      stream.next();
      if (tok.kind === "word") {
        if (typeText.length > 0 && !typeText.endsWith("(")) typeText += " ";
        typeText += tok.text;
      } else if (tok.text === ",") {
        typeText += tok.text;
      } else if (tok.text === "(") {
        typeText += "(";
      } else if (tok.text === ")") {
        typeText += ")";
      }
    }
    if (parenDepth !== 0) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "unbalanced parentheses in column type",
      );
    }
    if (typeText.length === 0) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `missing type in column "${columnName}"`,
      );
    }
    if (typeText.length > MAX_STRING_LENGTH) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_STRING_LENGTH",
        `column type exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
      );
    }

    // Column constraints, in any order.
    for (;;) {
      const ct = stream.peek();
      if (ct === undefined) break;
      if (ct.kind === "punct" && (ct.text === "," || ct.text === ")")) break;
      if (ct.kind !== "word") {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected token in column constraints",
        );
      }
      if (ct.upper === "NOT") {
        stream.next();
        const nullRes = stream.expectWord("NULL", "NOT NULL clause");
        if (!nullRes.success) return nullRes;
        const refused = refuseUnsupportedClause("NOT NULL");
        if (!refused.success) return refused;
      } else if (ct.upper === "NULL") {
        stream.next();
        const refused = refuseUnsupportedClause("NULL");
        if (!refused.success) return refused;
      } else if (ct.upper === "PRIMARY") {
        stream.next();
        const keyRes = stream.expectWord(
          "KEY",
          "inline PRIMARY KEY constraint",
        );
        if (!keyRes.success) return keyRes;
        if (primaryKey !== undefined) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "multiple PRIMARY KEY clauses in one table",
          );
        }
        primaryKey = [columnName];
      } else if (ct.upper === "UNIQUE") {
        stream.next();
        const refused = refuseUnsupportedClause("UNIQUE");
        if (!refused.success) return refused;
      } else if (ct.upper === "DEFAULT") {
        stream.next();
        const skipRes = skipDefaultExpression(stream);
        if (!skipRes.success) return skipRes;
      } else if (ct.upper === "REFERENCES") {
        stream.next();
        const tableRes = readQualifiedName(stream, "REFERENCES clause");
        if (!tableRes.success) return tableRes;
        const colRes = parseColumnList(stream, "REFERENCES clause");
        if (!colRes.success) return colRes;
        if (colRes.value.length !== 1) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "REFERENCES must name exactly one column in the supported subset",
          );
        }
        foreignKeys.push({
          from_column: columnName,
          to_table: tableRes.value,
          to_column: colRes.value[0],
        });
        const onRes = refuseReferentialAction(stream);
        if (!onRes.success) return onRes;
      } else if (ct.upper === "CHECK") {
        return refuseUnsupportedClause("CHECK");
      } else if (ct.upper === "CONSTRAINT") {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "CONSTRAINT is not supported as a column-level clause in the supported subset",
        );
      } else {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          `unexpected clause ${safeEcho(ct.upper)} in column definition`,
        );
      }
    }

    columnNames.add(columnName);
    columns.push({ name: columnName, type: typeText });
    if (columns.length > MAX_COLUMNS_PER_TABLE) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_COLUMNS_PER_TABLE",
        `table "${tableName}" exceeds MAX_COLUMNS_PER_TABLE (${MAX_COLUMNS_PER_TABLE})`,
      );
    }
    if (foreignKeys.length > MAX_COLUMNS_PER_TABLE) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_COLUMNS_PER_TABLE",
        `table "${tableName}" exceeds the foreign-key cap (${MAX_COLUMNS_PER_TABLE})`,
      );
    }
  }

  const trailing = stream.peek();
  if (trailing !== undefined) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "trailing tokens after the CREATE TABLE body",
    );
  }

  // Dangling PRIMARY KEY / FOREIGN KEY columns are malformed, not silently kept.
  if (primaryKey !== undefined) {
    for (const pk of primaryKey) {
      if (!columnNames.has(pk)) {
        return fail(
          "UNKNOWN_FIELD",
          "sql",
          `PRIMARY KEY references unknown column "${pk}" in table "${tableName}"`,
        );
      }
    }
  }
  for (const fk of foreignKeys) {
    if (!columnNames.has(fk.from_column)) {
      return fail(
        "UNKNOWN_FIELD",
        "sql",
        `FOREIGN KEY references unknown column "${fk.from_column}" in table "${tableName}"`,
      );
    }
  }

  const sortedColumns = [...columns].sort((a, b) =>
    compareCodePoint(a.name, b.name),
  );
  const table: SchemaTable = {
    name: tableName,
    columns: sortedColumns,
    ...(primaryKey !== undefined && primaryKey.length > 0
      ? { primary_key: [...primaryKey].sort(compareCodePoint) }
      : {}),
    ...(foreignKeys.length > 0
      ? {
          foreign_keys: [...foreignKeys].sort(
            (a, b) =>
              compareCodePoint(a.from_column, b.from_column) ||
              compareCodePoint(a.to_table, b.to_table) ||
              compareCodePoint(a.to_column, b.to_column),
          ),
        }
      : {}),
  };
  return ok({ table });
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Parse a bounded SQL DDL subset into a deterministic `SchemaSnapshot`.
 * Every unsupported or malformed construct returns a typed refusal; DEFAULT
 * expressions, comments, and data-row tokens are dropped at the boundary and
 * never echoed.
 */
export function parseSqlDdlToSchemaSnapshot(
  source: string,
  sql: string,
  options?: ParseSqlDdlOptions,
): Result<SchemaSnapshot> {
  const optionsResult = readParseSqlDdlOptions(options);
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

  const splitResult = stripCommentsAndSplit(sql);
  if (!splitResult.success) return splitResult;
  const statements = splitResult.value;

  const tables: SchemaTable[] = [];
  const tableNames = new Set<string>();
  for (const statement of statements) {
    const perStatementBudget = checkBudget(
      clock,
      MAX_PARSE_BUDGET_MS,
      "timeout",
    );
    if (!perStatementBudget.success) return perStatementBudget;
    const tokensResult = tokenize(statement);
    if (!tokensResult.success) return tokensResult;
    const postTokenBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!postTokenBudget.success) return postTokenBudget;
    const parsed = parseCreateTableStatement(
      new TokenStream(tokensResult.value),
      clock,
    );
    if (!parsed.success) return parsed;
    const table = parsed.value.table;
    if (tableNames.has(table.name)) {
      return fail(
        "DUPLICATE_NAME",
        "tables",
        `duplicate table name "${table.name}" in SQL input`,
      );
    }
    tableNames.add(table.name);
    tables.push(table);
    if (tables.length > MAX_DISCOVERY_TABLES) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_DISCOVERY_TABLES",
        `SQL input exceeds MAX_DISCOVERY_TABLES (${MAX_DISCOVERY_TABLES})`,
      );
    }
  }
  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!finalBudget.success) return finalBudget;

  const snapshot: SchemaSnapshot = {
    source,
    tables: [...tables].sort((a, b) => compareCodePoint(a.name, b.name)),
  };
  return ok(snapshot);
}
