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
import { compareCodePoint, MAX_STRING_LENGTH } from "./OntologyCodec.js";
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

/** Everything a table definition can say that `SchemaSnapshot` cannot hold. */
export const SQL_DDL_OMISSION_KINDS = [
  "not-null",
  "null",
  "unique",
  "check",
  "referential-action",
  "generated",
  "collation",
  "table-option",
  "composite-foreign-key",
  "foreign-key-without-column",
  "table-name",
  "column-name",
  "default",
  "schema-prefix",
  "left-out-table",
] as const;

export type SqlDdlOmissionKind = (typeof SQL_DDL_OMISSION_KINDS)[number];

/**
 * How often one kind of thing was left out of one table. `table` is empty for a
 * table whose name cannot be shown (a quoted or overlong one).
 */
export interface SqlDdlOmission {
  readonly table: string;
  readonly kind: SqlDdlOmissionKind;
  readonly count: number;
}

export interface SqlDdlReading {
  readonly snapshot: SchemaSnapshot;
  readonly omitted: readonly SqlDdlOmission[];
}

/** Injected options for `parseSqlDdl` and `parseSqlDdlToSchemaSnapshot`. */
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

interface Statement {
  readonly text: string;
  /** False for a last statement that has no `;`. */
  readonly terminated: boolean;
}

/**
 * Strip `--` line comments and `/* ... `*`/` block comments (recognized only
 * outside string literals and quoted names, honoring doubled-quote escapes)
 * and split the input on top-level `;` separators.
 */
function stripCommentsAndSplit(sql: string): Result<Statement[]> {
  const statements: Statement[] = [];
  const push = (text: string, terminated: boolean): void => {
    const trimmed = text.trim();
    if (trimmed.length > 0) statements.push({ text: trimmed, terminated });
  };
  let current = "";
  let depth = 0;
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const c = sql[i];
    // Both quote a string by other rules, which would move where it ends.
    const escapeString =
      c === "'" &&
      /(^|[^A-Za-z0-9_])[Ee]$/.test(sql.slice(Math.max(0, i - 2), i));
    if (c === "$" || escapeString) {
      return fail(
        "UNSUPPORTED_TYPE",
        "sql",
        "escape and dollar-quoted strings are outside the supported DDL subset",
      );
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= len) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            c === "'"
              ? "unterminated string literal in SQL input"
              : "unterminated quoted name in SQL input",
          );
        }
        if (sql[j] === c) {
          if (sql[j + 1] === c) {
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
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") i++;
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
      // PostgreSQL nests block comments, so this one would end elsewhere there.
      if (sql.slice(i + 2, end + 1).includes("/*")) {
        return fail(
          "UNSUPPORTED_TYPE",
          "sql",
          "nested block comments are outside the supported DDL subset",
        );
      }
      i = end + 2;
      current += " ";
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) {
      push(current, true);
      current = "";
      i++;
      continue;
    }
    current += c;
    i++;
  }
  push(current, false);
  if (statements.length === 0) {
    return fail("MALFORMED_ONTOLOGY", "sql", "empty or comment-only SQL input");
  }
  return ok(statements);
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

interface Token {
  readonly kind: "word" | "quoted" | "string" | "punct" | "other";
  readonly text: string;
  /** Upper-cased bare word; empty for a quoted name, which is never a keyword. */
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
    if (c === "'" || c === '"') {
      let value = "";
      let j = i + 1;
      for (;;) {
        if (j >= len) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "unterminated quoted text in SQL statement",
          );
        }
        if (statement[j] === c) {
          if (statement[j + 1] === c) {
            value += c;
            j += 2;
            continue;
          }
          break;
        }
        value += statement[j];
        j++;
      }
      // Literal contents are dropped by the parser and never echoed anywhere.
      tokens.push({
        kind: c === "'" ? "string" : "quoted",
        text: value,
        upper: "",
      });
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
    // The splitter keeps a `;` only when it is inside parentheses.
    if (c === ";") {
      return fail("MALFORMED_ONTOLOGY", "sql", 'unexpected ";" in parentheses');
    }
    // Operators and other symbols: opaque tokens, consumed inside DEFAULT and
    // CHECK expressions and array brackets, refused anywhere else.
    tokens.push({ kind: "other", text: c, upper: "" });
    i++;
  }
  return ok(tokens);
}

// ---------------------------------------------------------------------------
// Recursive-descent CREATE TABLE subset parser
// ---------------------------------------------------------------------------

/** Words that end a `DEFAULT` expression and never start a type. */
const CLAUSE_STOP_WORDS: ReadonlySet<string> = new Set([
  "AS",
  "CHECK",
  "COLLATE",
  "CONSTRAINT",
  "DEFAULT",
  "DEFERRABLE",
  "GENERATED",
  "INITIALLY",
  "NOT",
  "NULL",
  "PRIMARY",
  "REFERENCES",
  "UNIQUE",
]);

/** Words that may follow the first word of a type. */
const TYPE_CONTINUATION_WORDS: ReadonlySet<string> = new Set([
  "ARRAY",
  "CHAR",
  "CHARACTER",
  "DAY",
  "HOUR",
  "LOCAL",
  "MINUTE",
  "MONTH",
  "PRECISION",
  "SECOND",
  "SIGNED",
  "TIME",
  "TO",
  "UNSIGNED",
  "VARYING",
  "WITH",
  "WITHOUT",
  "YEAR",
  "ZEROFILL",
  "ZONE",
]);

/** Leading words that a refusal may repeat; any other word may be data. */
const KNOWN_STATEMENT_WORDS: ReadonlySet<string> = new Set(
  (
    "ALTER BEGIN COMMENT COMMIT COPY CREATE DELETE DOMAIN DROP EXTENSION " +
    "FUNCTION GLOBAL GRANT INDEX INSERT LOCAL MATERIALIZED OR POLICY " +
    "PROCEDURE REVOKE ROLE SCHEMA SELECT SEQUENCE SET TEMP TEMPORARY " +
    "TRIGGER TRUNCATE TYPE UNIQUE UPDATE VIEW WITH"
  ).split(" "),
);

function shownKeyword(upper: string): string {
  return KNOWN_STATEMENT_WORDS.has(upper) ? upper : "(not shown)";
}

/** A name as written; `quoted` names are never keywords. */
interface Name {
  readonly name: string;
  readonly quoted: boolean;
}

/** Kinds that are listed and never refused, also by the strict reader. */
type ListedOnlyKind = "default" | "schema-prefix";

type RefusableKind = Exclude<SqlDdlOmissionKind, ListedOnlyKind>;

/** The code with which the strict reader refuses each omission. */
const STRICT_CODES: Record<RefusableKind, OntologyCodecErrorCode> = {
  "not-null": "UNSUPPORTED_TYPE",
  null: "UNSUPPORTED_TYPE",
  unique: "UNSUPPORTED_TYPE",
  check: "UNSUPPORTED_TYPE",
  "referential-action": "UNSUPPORTED_TYPE",
  generated: "UNSUPPORTED_TYPE",
  collation: "UNSUPPORTED_TYPE",
  "table-option": "MALFORMED_ONTOLOGY",
  "composite-foreign-key": "MALFORMED_ONTOLOGY",
  "foreign-key-without-column": "MALFORMED_ONTOLOGY",
  "table-name": "MALFORMED_ONTOLOGY",
  "column-name": "MALFORMED_ONTOLOGY",
  "left-out-table": "MALFORMED_ONTOLOGY",
};

/** Count one omission, or refuse it when the reader is strict. */
type Note = (
  kind: RefusableKind,
  code?: OntologyCodecErrorCode,
) => Result<null>;

/** Count one listed-only omission; the strict reader ignores it. */
type Tally = (kind: ListedOnlyKind) => void;

function strictRefusal(
  kind: RefusableKind,
  code: OntologyCodecErrorCode = STRICT_CODES[kind],
): Result<never> {
  const message =
    kind === "table-name" || kind === "column-name"
      ? `a ${kind.replace("-", " ")} fails ^[A-Za-z][A-Za-z0-9_]{0,62}$`
      : `${kind} is not representable in SchemaSnapshot and is refused (never silently dropped)`;
  return fail(code, "sql", message);
}

class TokenStream {
  readonly tokens: readonly Token[];
  pos = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  next(): Token | undefined {
    const t = this.peek();
    if (t !== undefined) this.pos++;
    return t;
  }

  isWord(upper: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t !== undefined && t.kind === "word" && t.upper === upper;
  }

  isSymbol(text: string, offset = 0): boolean {
    const t = this.peek(offset);
    return (
      t !== undefined &&
      (t.kind === "punct" || t.kind === "other") &&
      t.text === text
    );
  }

  /** Consume the next token when it is the bare word `upper`. */
  takeWord(upper: string): boolean {
    if (!this.isWord(upper)) return false;
    this.pos++;
    return true;
  }

  takeSymbol(text: string): boolean {
    if (!this.isSymbol(text)) return false;
    this.pos++;
    return true;
  }

  expectWord(upper: string, context: string): Result<null> {
    return this.takeWord(upper)
      ? ok(null)
      : fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          `expected keyword ${upper} in ${context}`,
        );
  }

  expectSymbol(text: string, context: string): Result<null> {
    return this.takeSymbol(text)
      ? ok(null)
      : fail("MALFORMED_ONTOLOGY", "sql", `expected "${text}" in ${context}`);
  }
}

/** Read a bare or quoted name. Whether the name is allowed is judged later. */
function readName(stream: TokenStream, context: string): Result<Name> {
  const t = stream.next();
  if (t?.kind === "quoted" && t.text.length > 0) {
    return ok({ name: t.text, quoted: true });
  }
  if (t?.kind === "word" && !/^[0-9]/.test(t.text)) {
    return ok({ name: t.text, quoted: false });
  }
  return fail("MALFORMED_ONTOLOGY", "sql", `expected a name in ${context}`);
}

/** `name` or `schema.name`; the schema prefix is dropped. */
function readQualifiedName(
  stream: TokenStream,
  context: string,
  tally?: Tally,
): Result<Name> {
  const first = readName(stream, context);
  if (!first.success || !stream.takeSymbol(".")) return first;
  tally?.("schema-prefix");
  return readName(stream, context);
}

/** `(a, b, ...)`. */
function readColumnList(
  stream: TokenStream,
  context: string,
): Result<string[]> {
  const open = stream.expectSymbol("(", context);
  if (!open.success) return open;
  const columns: string[] = [];
  for (;;) {
    const column = readName(stream, context);
    if (!column.success) return column;
    columns.push(column.value.name);
    if (stream.takeSymbol(")")) return ok(columns);
    const comma = stream.expectSymbol(",", context);
    if (!comma.success) return comma;
  }
}

/** Skip a balanced `( ... )` without keeping anything from it. */
function skipParentheses(stream: TokenStream, context: string): Result<null> {
  const open = stream.expectSymbol("(", context);
  if (!open.success) return open;
  for (let depth = 1; depth > 0; ) {
    const t = stream.next();
    if (t === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        `unbalanced parentheses in ${context}`,
      );
    }
    if (t.kind === "punct" && t.text === "(") depth++;
    else if (t.kind === "punct" && t.text === ")") depth--;
  }
  return ok(null);
}

/** Words that make one value with the string literal after them. */
const TYPED_LITERAL_WORDS: ReadonlySet<string> = new Set(
  "B DATE INTERVAL N TIME TIMESTAMP TIMESTAMPTZ X".split(" "),
);

/**
 * Skip a `DEFAULT <expr>` and discard it without echoing it. Outside
 * parentheses a word may only stand where a value is due, so that a missing
 * `,` cannot make the next column part of the expression.
 */
function skipDefaultExpression(stream: TokenStream): Result<null> {
  let depth = 0;
  // `DEFAULT NULL`: here the stop word is the whole expression.
  let valueDue = !stream.takeWord("NULL");
  let consumed = valueDue ? 0 : 1;
  for (;;) {
    const t = stream.peek();
    if (t === undefined) break;
    const symbol = t.kind === "punct" || t.kind === "other" ? t.text : "";
    const closes = symbol === ")" || symbol === "]";
    if (depth === 0) {
      if (closes || symbol === ",") break;
      if (t.kind === "word" && CLAUSE_STOP_WORDS.has(t.upper)) break;
    }
    consumed++;
    if (symbol === "(" || symbol === "[") {
      depth++;
    } else if (closes) {
      depth--;
      valueDue = false;
    } else if (depth === 0) {
      if (symbol === ":" && stream.isSymbol(":", 1)) {
        stream.pos += 2;
        const cast = readColumnType(stream);
        if (!cast.success) return cast;
        valueDue = false;
        continue;
      }
      if (symbol !== "") {
        valueDue = true;
      } else if (valueDue) {
        const next = stream.peek(1);
        valueDue = TYPED_LITERAL_WORDS.has(t.upper) && next?.kind === "string";
      } else if (
        stream.isWord("AT") &&
        stream.isWord("TIME", 1) &&
        stream.isWord("ZONE", 2)
      ) {
        stream.pos += 2;
        valueDue = true;
      } else if (
        // `1e10` is read as a number and a word.
        !/^E[0-9]*$/.test(t.upper) ||
        !/^[0-9]+$/.test(stream.tokens[stream.pos - 1].text)
      ) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected words in DEFAULT expression",
        );
      }
    }
    stream.next();
  }
  if (depth !== 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "unbalanced parentheses in DEFAULT expression",
    );
  }
  if (consumed === 0) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "DEFAULT must be followed by an expression",
    );
  }
  return ok(null);
}

/** `(255)`, `(10,2)`; words only for the geometry types (`(Point,4326)`). */
function readTypeModifier(
  stream: TokenStream,
  wordsAllowed: boolean,
): Result<string> {
  stream.next(); // consume "("
  const parts: string[] = [];
  for (;;) {
    const sign = stream.takeSymbol("-") ? "-" : "";
    const t = stream.next();
    if (t?.kind !== "word" || !(wordsAllowed || /^[0-9]+$/.test(t.text))) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "unsupported column type modifier",
      );
    }
    parts.push(sign + t.text);
    if (stream.takeSymbol(")")) return ok(`(${parts.join(",")})`);
    const comma = stream.expectSymbol(",", "column type modifier");
    if (!comma.success) return comma;
  }
}

function readColumnType(stream: TokenStream): Result<string> {
  const missing = (): Result<never> =>
    fail("MALFORMED_ONTOLOGY", "sql", "missing type in column definition");
  const first = stream.peek();
  if (
    first === undefined ||
    (first.kind !== "word" && first.kind !== "quoted") ||
    CLAUSE_STOP_WORDS.has(first.upper)
  ) {
    return missing();
  }
  const base = readQualifiedName(stream, "column type");
  if (!base.success) return base;
  // A quoted type name becomes part of the snapshot, so it must be a name.
  if (base.value.quoted && !NAME_RE.test(base.value.name)) return missing();
  let type = base.value.name;
  const wordsAllowed = /^geo(metry|graphy)$/i.test(type);
  let modifiable = true;
  for (;;) {
    if (type.length > MAX_STRING_LENGTH) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_STRING_LENGTH",
        `column type exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
      );
    }
    const t = stream.peek();
    if (modifiable && stream.isSymbol("(")) {
      const modifier = readTypeModifier(stream, wordsAllowed);
      if (!modifier.success) return modifier;
      type += modifier.value;
      modifiable = false;
    } else if (stream.takeSymbol("[")) {
      const size = stream.peek();
      let length = "";
      if (size?.kind === "word" && /^[0-9]+$/.test(size.text)) {
        length = size.text;
        stream.next();
      }
      const close = stream.expectSymbol("]", "array type");
      if (!close.success) return close;
      type += `[${length}]`;
    } else if (t?.kind === "word" && TYPE_CONTINUATION_WORDS.has(t.upper)) {
      stream.next();
      type += ` ${t.text}`;
      modifiable = true;
    } else {
      return ok(type);
    }
  }
}

/**
 * What may follow a key: `DEFERRABLE` and `INITIALLY`, and after `REFERENCES`
 * also `MATCH` and `ON DELETE` / `ON UPDATE`.
 */
function readKeyTail(
  stream: TokenStream,
  note: Note,
  references: boolean,
): Result<null> {
  for (;;) {
    if (stream.takeWord("DEFERRABLE")) {
      // Nothing more to read.
    } else if (stream.isWord("NOT") && stream.isWord("DEFERRABLE", 1)) {
      stream.pos += 2;
    } else if (stream.takeWord("INITIALLY")) {
      if (!stream.takeWord("DEFERRED")) {
        const res = stream.expectWord("IMMEDIATE", "INITIALLY clause");
        if (!res.success) return res;
      }
    } else if (references && stream.takeWord("MATCH")) {
      if (!stream.takeWord("FULL") && !stream.takeWord("PARTIAL")) {
        const res = stream.expectWord("SIMPLE", "MATCH clause");
        if (!res.success) return res;
      }
    } else if (stream.takeWord("ON")) {
      if (!references) return strictRefusal("referential-action");
      const res = readReferentialAction(stream);
      if (!res.success) return res;
    } else {
      return ok(null);
    }
    const noted = note("referential-action");
    if (!noted.success) return noted;
  }
}

/** The part of `ON DELETE` / `ON UPDATE` after `ON`. */
function readReferentialAction(stream: TokenStream): Result<null> {
  if (!stream.takeWord("DELETE")) {
    const event = stream.expectWord("UPDATE", "ON clause");
    if (!event.success) return event;
  }
  if (stream.takeWord("CASCADE") || stream.takeWord("RESTRICT")) {
    return ok(null);
  }
  if (stream.takeWord("NO")) {
    return stream.expectWord("ACTION", "ON clause");
  }
  const set = stream.expectWord("SET", "ON clause");
  if (!set.success) return set;
  if (!stream.takeWord("NULL")) {
    const value = stream.expectWord("DEFAULT", "ON clause");
    if (!value.success) return value;
  }
  if (!stream.isSymbol("(")) return ok(null);
  const columns = readColumnList(stream, "ON clause");
  return columns.success ? ok(null) : columns;
}

/** `UNIQUE [NULLS [NOT] DISTINCT]`, after the word `UNIQUE`. */
function readNullsDistinct(stream: TokenStream): Result<null> {
  if (!stream.takeWord("NULLS")) return ok(null);
  stream.takeWord("NOT");
  return stream.expectWord("DISTINCT", "UNIQUE constraint");
}

/** The part of a column's `GENERATED` / `AS` clause after those words. */
function readGenerated(stream: TokenStream, short: boolean): Result<null> {
  if (!short) {
    if (!stream.takeWord("ALWAYS")) {
      const by = stream.expectWord("BY", "GENERATED clause");
      if (!by.success) return by;
      const def = stream.expectWord("DEFAULT", "GENERATED clause");
      if (!def.success) return def;
    }
    const as = stream.expectWord("AS", "GENERATED clause");
    if (!as.success) return as;
    if (stream.takeWord("IDENTITY")) {
      return stream.isSymbol("(")
        ? skipParentheses(stream, "identity options")
        : ok(null);
    }
  }
  const expression = skipParentheses(stream, "computed column");
  if (!expression.success) return expression;
  if (!stream.takeWord("STORED")) stream.takeWord("VIRTUAL");
  return ok(null);
}

interface Reference {
  readonly from: string;
  readonly table: Name;
  /** Undefined for `REFERENCES u` without a column. */
  readonly column: string | undefined;
}

interface TableBody {
  readonly columns: SchemaColumn[];
  readonly columnNames: Set<string>;
  readonly references: Reference[];
  /** Columns named by a foreign key over several columns. */
  readonly compositeColumns: string[];
  primaryKey: string[] | undefined;
}

const SECOND_PRIMARY_KEY = "multiple PRIMARY KEY clauses in one table";

/** The part of a `REFERENCES` clause after that word. */
function readReferences(
  stream: TokenStream,
  note: Note,
  tally: Tally,
  body: TableBody,
  from: readonly string[],
): Result<null> {
  const table = readQualifiedName(stream, "REFERENCES clause", tally);
  if (!table.success) return table;
  let to: string[] | undefined;
  if (stream.isSymbol("(")) {
    const columns = readColumnList(stream, "REFERENCES clause");
    if (!columns.success) return columns;
    to = columns.value;
  }
  if (to !== undefined && to.length !== from.length) {
    return fail(
      "MALFORMED_ONTOLOGY",
      "sql",
      "REFERENCES must name as many columns as the foreign key",
    );
  }
  if (from.length === 1) {
    body.references.push({
      from: from[0],
      table: table.value,
      column: to?.[0],
    });
  } else {
    const noted = note("composite-foreign-key");
    if (!noted.success) return noted;
    for (const column of from) body.compositeColumns.push(column);
  }
  return readKeyTail(stream, note, true);
}

/** A table-level constraint, or `null` when the item is a column. */
function readTableConstraint(
  stream: TokenStream,
  note: Note,
  tally: Tally,
  body: TableBody,
): Result<boolean> {
  const done = (res: Result<null>): Result<boolean> =>
    res.success ? ok(true) : res;
  let named = false;
  if (stream.takeWord("CONSTRAINT")) {
    named = true;
    const name = readName(stream, "CONSTRAINT clause");
    if (!name.success) return name;
  }
  if (stream.takeWord("PRIMARY")) {
    const key = stream.expectWord("KEY", "table-level PRIMARY KEY constraint");
    if (!key.success) return key;
    if (body.primaryKey !== undefined) {
      return fail("MALFORMED_ONTOLOGY", "sql", SECOND_PRIMARY_KEY);
    }
    const columns = readColumnList(stream, "PRIMARY KEY constraint");
    if (!columns.success) return columns;
    body.primaryKey = columns.value;
    return done(readKeyTail(stream, note, false));
  }
  if (stream.takeWord("FOREIGN")) {
    const key = stream.expectWord("KEY", "table-level FOREIGN KEY constraint");
    if (!key.success) return key;
    const columns = readColumnList(stream, "FOREIGN KEY constraint");
    if (!columns.success) return columns;
    const word = stream.expectWord("REFERENCES", "FOREIGN KEY constraint");
    if (!word.success) return word;
    return done(readReferences(stream, note, tally, body, columns.value));
  }
  if (stream.takeWord("UNIQUE")) {
    const noted = note("unique");
    if (!noted.success) return noted;
    const nulls = readNullsDistinct(stream);
    if (!nulls.success) return nulls;
    const columns = readColumnList(stream, "UNIQUE constraint");
    if (!columns.success) return columns;
    return done(readKeyTail(stream, note, false));
  }
  if (stream.takeWord("CHECK")) {
    const noted = note("check");
    if (!noted.success) return noted;
    const expression = skipParentheses(stream, "CHECK constraint");
    if (!expression.success) return expression;
    if (stream.takeWord("NO")) {
      return done(stream.expectWord("INHERIT", "CHECK constraint"));
    }
    return ok(true);
  }
  const exclude =
    stream.isWord("EXCLUDE") &&
    (stream.isWord("USING", 1) || stream.isSymbol("(", 1));
  // `LIKE u` would copy columns that are not in this statement.
  if (stream.isWord("LIKE") || exclude) {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      "LIKE and EXCLUDE items are outside the supported CREATE TABLE subset",
    );
  }
  if (!named) return ok(false);
  return fail(
    stream.peek()?.kind === "word" ? "UNSUPPORTED_TYPE" : "MALFORMED_ONTOLOGY",
    "sql",
    "a named constraint has no supported body",
  );
}

/** Column constraints, in any order, up to the end of the item. */
function readColumnConstraints(
  stream: TokenStream,
  note: Note,
  tally: Tally,
  body: TableBody,
  column: string,
): Result<null> {
  for (;;) {
    const t = stream.peek();
    if (t === undefined || stream.isSymbol(",") || stream.isSymbol(")")) {
      return ok(null);
    }
    stream.next();
    let res: Result<null> = ok(null);
    switch (t.upper) {
      case "NOT":
        if (stream.takeWord("DEFERRABLE")) {
          res = note("referential-action");
        } else {
          const word = stream.expectWord("NULL", "NOT NULL clause");
          res = word.success ? note("not-null") : word;
        }
        break;
      case "NULL":
        res = note("null");
        break;
      case "PRIMARY": {
        const key = stream.expectWord("KEY", "inline PRIMARY KEY constraint");
        if (!key.success) return key;
        if (body.primaryKey !== undefined) {
          return fail("MALFORMED_ONTOLOGY", "sql", SECOND_PRIMARY_KEY);
        }
        body.primaryKey = [column];
        res = readKeyTail(stream, note, false);
        break;
      }
      case "UNIQUE": {
        const noted = note("unique");
        if (!noted.success) return noted;
        const nulls = readNullsDistinct(stream);
        res = nulls.success ? readKeyTail(stream, note, false) : nulls;
        break;
      }
      case "DEFAULT":
        res = skipDefaultExpression(stream);
        if (res.success) tally("default");
        break;
      case "REFERENCES":
        res = readReferences(stream, note, tally, body, [column]);
        break;
      case "CHECK": {
        const noted = note("check");
        if (!noted.success) return noted;
        res = skipParentheses(stream, "CHECK constraint");
        if (res.success && stream.takeWord("NO")) {
          res = stream.expectWord("INHERIT", "CHECK constraint");
        }
        break;
      }
      case "COLLATE": {
        const noted = note("collation");
        if (!noted.success) return noted;
        const name = readQualifiedName(stream, "COLLATE clause");
        if (!name.success) return name;
        break;
      }
      case "GENERATED":
      case "AS": {
        const noted = note("generated");
        if (!noted.success) return noted;
        res = readGenerated(stream, t.upper === "AS");
        break;
      }
      case "DEFERRABLE":
      case "INITIALLY":
        stream.pos--;
        res = readKeyTail(stream, note, false);
        break;
      case "CONSTRAINT": {
        const name = readName(stream, "CONSTRAINT clause");
        if (!name.success) return name;
        const next = stream.peek();
        if (next === undefined || !CLAUSE_STOP_WORDS.has(next.upper)) {
          return fail(
            "MALFORMED_ONTOLOGY",
            "sql",
            "a named constraint has no supported body",
          );
        }
        break;
      }
      default:
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "unexpected clause in column definition",
        );
    }
    if (!res.success) return res;
  }
}

/** Storage options after the closing parenthesis; none changes a column. */
function readTableOptions(stream: TokenStream, note: Note): Result<null> {
  while (stream.peek() !== undefined) {
    let res: Result<null>;
    if (stream.takeWord("WITH")) {
      res = skipParentheses(stream, "WITH clause");
    } else if (stream.takeWord("WITHOUT")) {
      res = stream.expectWord("OIDS", "WITHOUT clause");
    } else if (stream.takeWord("TABLESPACE") || stream.takeWord("USING")) {
      const name = readName(stream, "table option");
      res = name.success ? ok(null) : name;
    } else if (stream.takeWord("PARTITION")) {
      const by = stream.expectWord("BY", "PARTITION BY clause");
      if (!by.success) return by;
      const method = readName(stream, "PARTITION BY clause");
      if (!method.success) return method;
      res = skipParentheses(stream, "PARTITION BY clause");
    } else {
      return fail(
        stream.isWord("INHERITS") || stream.isWord("AS")
          ? "UNSUPPORTED_TYPE"
          : "MALFORMED_ONTOLOGY",
        "sql",
        "unsupported tokens after the CREATE TABLE body",
      );
    }
    if (!res.success) return res;
    const noted = note("table-option");
    if (!noted.success) return noted;
  }
  return ok(null);
}

interface ParsedTable extends TableBody {
  readonly name: Name;
  readonly omitted: Map<SqlDdlOmissionKind, number>;
}

function parseCreateTableStatement(
  stream: TokenStream,
  clock: DecodeClock,
  strict: boolean,
): Result<ParsedTable> {
  const omitted = new Map<SqlDdlOmissionKind, number>();
  const note: Note = (kind, code) => {
    if (strict) return strictRefusal(kind, code);
    omitted.set(kind, (omitted.get(kind) ?? 0) + 1);
    return ok(null);
  };

  const tally: Tally = (kind) => {
    if (!strict) omitted.set(kind, (omitted.get(kind) ?? 0) + 1);
  };

  const create = stream.next();
  if (create === undefined || create.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", "empty SQL statement");
  }
  if (create.upper !== "CREATE") {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      `statement keyword ${shownKeyword(create.upper)} is outside the CREATE TABLE subset`,
    );
  }
  if (stream.takeWord("UNLOGGED")) {
    const noted = note("table-option", "UNSUPPORTED_TYPE");
    if (!noted.success) return noted;
  }
  const tableKw = stream.next();
  if (tableKw === undefined || tableKw.kind !== "word") {
    return fail("MALFORMED_ONTOLOGY", "sql", "expected TABLE after CREATE");
  }
  if (tableKw.upper !== "TABLE") {
    return fail(
      "UNSUPPORTED_TYPE",
      "sql",
      `CREATE ${shownKeyword(tableKw.upper)} is outside the supported CREATE TABLE subset`,
    );
  }
  if (stream.takeWord("IF")) {
    const notRes = stream.expectWord("NOT", "IF NOT EXISTS");
    if (!notRes.success) return notRes;
    const existsRes = stream.expectWord("EXISTS", "IF NOT EXISTS");
    if (!existsRes.success) return existsRes;
  }
  const name = readQualifiedName(stream, "CREATE TABLE", tally);
  if (!name.success) return name;
  const openRes = stream.expectSymbol("(", "CREATE TABLE");
  if (!openRes.success) return openRes;

  const body: TableBody = {
    columns: [],
    columnNames: new Set<string>(),
    references: [],
    compositeColumns: [],
    primaryKey: undefined,
  };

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
    if (stream.takeSymbol(")")) {
      if (expectItem) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "CREATE TABLE body has a missing column or constraint before ')'",
        );
      }
      break;
    }
    if (stream.takeSymbol(",")) {
      if (expectItem) {
        return fail(
          "MALFORMED_ONTOLOGY",
          "sql",
          "CREATE TABLE body has an empty item before ','",
        );
      }
      expectItem = true;
      continue;
    }
    if (t.kind !== "word" && t.kind !== "quoted") {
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

    const constraint = readTableConstraint(stream, note, tally, body);
    if (!constraint.success) return constraint;
    if (constraint.value) continue;

    // Column definition.
    const column = readName(stream, "column definition");
    if (!column.success) return column;
    const columnName = column.value.name;
    if (stream.isSymbol(".")) {
      return fail(
        "UNSUPPORTED_TYPE",
        "sql",
        "qualified column names are outside the supported DDL subset",
      );
    }
    if (body.columnNames.has(columnName)) {
      return fail(
        "DUPLICATE_NAME",
        "sql",
        NAME_RE.test(columnName)
          ? `duplicate column name "${columnName}"`
          : "duplicate column name",
      );
    }
    const type = readColumnType(stream);
    if (!type.success) return type;
    const constraints = readColumnConstraints(
      stream,
      note,
      tally,
      body,
      columnName,
    );
    if (!constraints.success) return constraints;

    body.columnNames.add(columnName);
    body.columns.push({ name: columnName, type: type.value });
    if (body.columns.length > MAX_COLUMNS_PER_TABLE) {
      return fail(
        "BOUNDS_EXCEEDED",
        "MAX_COLUMNS_PER_TABLE",
        `a table exceeds MAX_COLUMNS_PER_TABLE (${MAX_COLUMNS_PER_TABLE})`,
      );
    }
    if (body.references.length > MAX_COLUMNS_PER_TABLE) break;
  }

  if (body.references.length > MAX_COLUMNS_PER_TABLE) {
    return fail(
      "BOUNDS_EXCEEDED",
      "MAX_COLUMNS_PER_TABLE",
      `a table exceeds the foreign-key cap (${MAX_COLUMNS_PER_TABLE})`,
    );
  }
  const options = readTableOptions(stream, note);
  if (!options.success) return options;

  // Dangling PRIMARY KEY / FOREIGN KEY columns are malformed, not silently kept.
  const keyColumns: [string, readonly string[]][] = [
    ["PRIMARY KEY", body.primaryKey ?? []],
    ["FOREIGN KEY", body.references.map((r) => r.from)],
    ["FOREIGN KEY", body.compositeColumns],
  ];
  for (const [key, columns] of keyColumns) {
    for (const column of columns) {
      if (!body.columnNames.has(column)) {
        return fail(
          "UNKNOWN_FIELD",
          "sql",
          NAME_RE.test(column)
            ? `${key} references unknown column "${column}"`
            : `${key} references an unknown column`,
        );
      }
    }
  }
  return ok({ ...body, name: name.value, omitted });
}

// ---------------------------------------------------------------------------
// Assembly: what is left out as a whole, and keys that need another table
// ---------------------------------------------------------------------------

/** Columns of one table whose names the ontology's name rule does not allow. */
function refusedColumnCount(table: ParsedTable): number {
  return table.columns.filter((c) => !NAME_RE.test(c.name)).length;
}

function assembleReading(
  source: string,
  parsed: readonly ParsedTable[],
  strict: boolean,
): Result<SqlDdlReading> {
  const counts = new Map<string, Map<SqlDdlOmissionKind, number>>();
  const add = (
    table: string,
    kind: SqlDdlOmissionKind,
    count: number,
  ): Result<null> => {
    // Listed-only kinds are never collected by the strict reader.
    if (strict) return strictRefusal(kind as RefusableKind);
    const kinds = counts.get(table) ?? new Map<SqlDdlOmissionKind, number>();
    kinds.set(kind, (kinds.get(kind) ?? 0) + count);
    counts.set(table, kinds);
    return ok(null);
  };

  // Names are compared as written: `t` and `T` are two tables.
  const byName = new Map(parsed.map((t) => [t.name.name, t]));
  const tables: SchemaTable[] = [];
  for (const table of parsed) {
    const { name, quoted } = table.name;
    if (!NAME_RE.test(name)) {
      const shown = !quoted && name.length <= 63 ? name : "";
      const noted = add(shown, "table-name", 1);
      if (!noted.success) return noted;
      continue;
    }
    const refused = refusedColumnCount(table);
    if (refused > 0) {
      const noted = add(name, "column-name", refused);
      if (!noted.success) return noted;
      const leftOut = add(name, "left-out-table", 1);
      if (!leftOut.success) return leftOut;
      continue;
    }
    for (const [kind, count] of table.omitted) {
      const noted = add(name, kind, count);
      if (!noted.success) return noted;
    }

    const foreignKeys: SchemaForeignKey[] = [];
    for (const reference of table.references) {
      const target = reference.table.name;
      let column = reference.column;
      let kind: SqlDdlOmissionKind | undefined;
      if (!NAME_RE.test(target)) {
        kind = "table-name";
      } else {
        if (column === undefined) {
          const key = byName.get(target)?.primaryKey;
          if (key?.length === 1) column = key[0];
        }
        if (column === undefined) kind = "foreign-key-without-column";
        else if (!NAME_RE.test(column)) kind = "column-name";
      }
      if (kind !== undefined) {
        const noted = add(name, kind, 1);
        if (!noted.success) return noted;
        continue;
      }
      foreignKeys.push({
        from_column: reference.from,
        to_table: target,
        to_column: column as string,
      });
    }

    tables.push({
      name,
      columns: [...table.columns].sort((a, b) =>
        compareCodePoint(a.name, b.name),
      ),
      ...(table.primaryKey !== undefined
        ? { primary_key: [...table.primaryKey].sort(compareCodePoint) }
        : {}),
      ...(foreignKeys.length > 0
        ? {
            foreign_keys: foreignKeys.sort(
              (a, b) =>
                compareCodePoint(a.from_column, b.from_column) ||
                compareCodePoint(a.to_table, b.to_table) ||
                compareCodePoint(a.to_column, b.to_column),
            ),
          }
        : {}),
    });
  }

  const omitted: SqlDdlOmission[] = [];
  for (const [table, kinds] of counts) {
    for (const [kind, count] of kinds) omitted.push({ table, kind, count });
  }
  omitted.sort(
    (a, b) =>
      compareCodePoint(a.table, b.table) || compareCodePoint(a.kind, b.kind),
  );
  return ok({
    snapshot: {
      source,
      tables: tables.sort((a, b) => compareCodePoint(a.name, b.name)),
    },
    omitted,
  });
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Parse several SQL texts as one schema, so that a key may point to a table of
 * another text. Each text has its own parse budget. With `strict`, anything
 * that would be left out is a refusal.
 */
export function parseSqlDdlSources(
  source: string,
  sqlTexts: readonly string[],
  options: ParseSqlDdlOptions | undefined,
  strict: boolean,
): Result<SqlDdlReading> {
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

  const parsed: ParsedTable[] = [];
  const tableNames = new Set<string>();
  // Tables kept and tables left out are capped separately.
  let kept = 0;
  let leftOut = 0;
  for (const sql of sqlTexts) {
    if (typeof sql !== "string") {
      return fail("MALFORMED_ONTOLOGY", "sql", "sql must be a string");
    }
    if (sql.includes("\0")) {
      return fail(
        "MALFORMED_ONTOLOGY",
        "sql",
        "sql must not contain NUL bytes",
      );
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

    for (const statement of splitResult.value) {
      const perStatementBudget = checkBudget(
        clock,
        MAX_PARSE_BUDGET_MS,
        "timeout",
      );
      if (!perStatementBudget.success) return perStatementBudget;
      const tokensResult = tokenize(statement.text);
      if (!tokensResult.success) return tokensResult;
      const postTokenBudget = checkBudget(
        clock,
        MAX_PARSE_BUDGET_MS,
        "timeout",
      );
      if (!postTokenBudget.success) return postTokenBudget;
      const result = parseCreateTableStatement(
        new TokenStream(tokensResult.value),
        clock,
        strict,
      );
      if (!result.success) {
        // A last statement without `;` counts only when it parses in full.
        const code = (result.error as OntologyCodecError).code;
        return statement.terminated ||
          code === "BOUNDS_EXCEEDED" ||
          code === "HOSTILE_INPUT"
          ? result
          : fail(
              "MALFORMED_ONTOLOGY",
              "sql",
              "trailing garbage after the final SQL statement",
            );
      }
      const table = result.value;
      const { name } = table.name;
      if (tableNames.has(name)) {
        return fail(
          "DUPLICATE_NAME",
          "tables",
          NAME_RE.test(name)
            ? `duplicate table name "${name}" in SQL input`
            : "duplicate table name in SQL input",
        );
      }
      tableNames.add(name);
      parsed.push(table);
      if (NAME_RE.test(name) && refusedColumnCount(table) === 0) kept++;
      else leftOut++;
      if (kept > MAX_DISCOVERY_TABLES || leftOut > MAX_DISCOVERY_TABLES) {
        return fail(
          "BOUNDS_EXCEEDED",
          "MAX_DISCOVERY_TABLES",
          `SQL input exceeds MAX_DISCOVERY_TABLES (${MAX_DISCOVERY_TABLES})`,
        );
      }
    }
    const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!finalBudget.success) return finalBudget;
  }
  return assembleReading(source, parsed, strict);
}

/**
 * Parse a bounded SQL DDL subset into a deterministic `SchemaSnapshot` and the
 * list of what the snapshot cannot hold. A construct that would make columns
 * missing or wrong is a typed refusal; DEFAULT and CHECK expressions, computed
 * columns, comments and data-row tokens are never echoed.
 */
export function parseSqlDdl(
  source: string,
  sql: string,
  options?: ParseSqlDdlOptions,
): Result<SqlDdlReading> {
  return parseSqlDdlSources(source, [sql], options, false);
}

/** `parseSqlDdl`, refusing any input that it could not represent in full. */
export function parseSqlDdlToSchemaSnapshot(
  source: string,
  sql: string,
  options?: ParseSqlDdlOptions,
): Result<SchemaSnapshot> {
  const result = parseSqlDdlSources(source, [sql], options, true);
  return result.success ? ok(result.value.snapshot) : result;
}
