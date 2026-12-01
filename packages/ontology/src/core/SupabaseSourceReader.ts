// packages/ontology/src/core/SupabaseSourceReader.ts
//
// Pure, environment-agnostic Supabase source reader. ZERO `node:*`,
// filesystem, or network imports. It accepts caller-supplied, read-only
// Supabase Postgres catalog exports (JSON rows: `auth` schema tables/columns,
// `pg_policies` rows, and `storage` bucket rows) and deterministically
// produces a `SchemaSnapshot` plus review-only tenancy and access proposals.
//
// Hostile-input contract (mirrors OntologyCodec / SqlDdlReader):
// - every input is untrusted; all inspection goes through own-property
//   descriptors (accessors are never invoked),
// - Proxies, non-plain prototypes, sparse arrays, and prototype-polluting
//   keys are refused BEFORE any descriptor read,
// - rows carrying credential-shaped own keys are refused without reading or
//   echoing their values,
// - policy expression text is strictly pattern-matched in memory and then
//   discarded — never stored in output, never echoed in errors,
// - row counts, string lengths, nesting depth, and a wall-clock budget are
//   bounded BEFORE allocation or iteration,
// - the reader NEVER throws: it returns a typed Result.

import type {
  IsProxyDetector,
  OntologyCodecErrorCode,
  Result,
} from "./OntologyAst.js";
import { OntologyCodecError, err, ok } from "./OntologyAst.js";
import {
  MAX_OBJECT_FIELDS,
  compareCodePoint,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readIdentifier,
  readOwnDataProperty,
  safeEcho,
} from "./OntologyCodec.js";
import {
  DISCOVERY_DATA_ONLY_NOTICE,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_COLUMNS_PER_TABLE,
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  buildClock,
  checkBudget,
  refusePollutingOwnKeys,
  type DecodeClock,
  type SchemaColumn,
  type SchemaForeignKey,
  type SchemaSnapshot,
  type SchemaTable,
} from "./LinkProposals.js";
import { DEFAULT_TENANT_CLAIM } from "./PostgresRlsPolicies.js";
import { utf8ByteLengthBounded } from "./SqlDdlReader.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Hard cap on `auth` schema tables per decoded snapshot. */
export const MAX_SUPABASE_AUTH_TABLES = 64;

/** Hard cap on `pg_policies` rows accepted for one read. */
export const MAX_SUPABASE_POLICIES = 128;

/** Hard cap on `storage` bucket rows accepted for one read. */
export const MAX_SUPABASE_BUCKETS = 64;

/** Hard cap on the UTF-8 byte length of one policy expression (`qual` / `with_check`). */
export const MAX_POLICY_EXPR_BYTES = 1024;

/** Hard cap on the nesting depth of any untrusted input structure. */
export const MAX_READ_DEPTH = 6;

/**
 * Structural preflight cap for catalog row arrays: the per-collection bounds
 * below enforce the exact counts; this cap only stops an attacker-sized array
 * before the walk (bound-before-iteration discipline).
 */
const MAX_PREFLIGHT_ROW_ITEMS =
  MAX_SUPABASE_AUTH_TABLES * MAX_COLUMNS_PER_TABLE;

/**
 * Aggregate work cap shared across the WHOLE preflight scan: per-object and
 * per-array bounds still allow large repeated subtrees to be traversed many
 * times, so the total number of scanned nodes is bounded as well.
 */
export const MAX_PREFLIGHT_NODES = MAX_PREFLIGHT_ROW_ITEMS * 16;

/** Keys that must never appear on untrusted objects. */
const POLLUTING_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Credential-shaped key tokens. ANY own key whose lowercased name contains
 * one of these tokens is refused without reading its value — fail closed,
 * so a key like `service_role_key` or `jwtSecret` is caught too.
 */
const CREDENTIAL_KEY_TOKENS: readonly string[] = [
  "password",
  "encrypted_password",
  "secret",
  "jwt_secret",
  "service_role",
  "anon_key",
  "api_key",
  "token",
  "private_key",
  "connection_string",
  "credential",
];

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One `information_schema`-style column row for the `auth` schema. */
export interface SupabaseCatalogColumnRow {
  /** Owning schema; must be `auth` (or omitted with an `auth.`-qualified name). */
  readonly table_schema?: string;
  readonly table_name: string;
  readonly column_name: string;
  readonly data_type: string;
  readonly is_primary_key?: boolean;
  readonly referenced_table?: string;
  readonly referenced_column?: string;
}

/** One `pg_policies` row. Expression text is pattern-matched and discarded. */
export interface SupabasePolicyRow {
  readonly schemaname: string;
  readonly tablename: string;
  readonly policyname: string;
  readonly cmd: string;
  readonly qual?: string;
  readonly with_check?: string;
  readonly roles?: readonly string[];
}

/** One `storage.buckets` metadata row (structural fields only). */
export interface SupabaseStorageBucketRow {
  readonly id: string;
  readonly name: string;
  readonly public: boolean;
}

/** The read-only catalog payload accepted by `readSupabaseSource`. */
export interface SupabaseSourceInput {
  readonly source: string;
  readonly auth_columns: readonly SupabaseCatalogColumnRow[];
  readonly policies?: readonly SupabasePolicyRow[];
  readonly buckets?: readonly SupabaseStorageBucketRow[];
}

/** Evidence kinds carried by tenancy / access proposals. */
export type SupabaseTenancyEvidenceKind =
  | "auth_users_table"
  | "tenant_claim_in_policy"
  | "auth_uid_in_policy"
  | "bucket_metadata";

/** A review-only tenancy or access proposal. */
export interface SupabaseTenancyAccessProposal {
  readonly kind: "tenancy" | "access";
  readonly status: "pending";
  readonly target_table: string;
  /** The tenant claim the tenancy evidence maps to (tenancy kind only). */
  readonly claim?: string;
  readonly evidence_kind: SupabaseTenancyEvidenceKind;
  readonly provenance: {
    readonly source: string;
    readonly path: string;
  };
}

/** Review document destined for `LINK_PROPOSAL_REVIEW_TARGET` (read-only). */
export interface SupabaseProposalReviewDocument {
  readonly schema_version: "1.0";
  readonly target: string;
  readonly data_only_notice: string;
  readonly proposals: readonly SupabaseTenancyAccessProposal[];
}

/** The pure result of one Supabase source read. */
export interface SupabaseSourceReadResult {
  readonly snapshot: SchemaSnapshot;
  readonly review: SupabaseProposalReviewDocument;
}

/**
 * Injected options for `readSupabaseSource`. The `isProxy` detector is NOT
 * part of this bag: it is supplied as a separate, dedicated argument so the
 * bag itself can be Proxy-gated BEFORE any reflection touches it (a detector
 * living inside the bag would have to be read through a possible Proxy).
 */
export interface ReadSupabaseSourceOptions {
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

function fail(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): Result<never> {
  return err(new OntologyCodecError(code, path, message));
}

// ---------------------------------------------------------------------------
// Descriptor-only preflight scan (never reads or records values)
// ---------------------------------------------------------------------------

/**
 * Mutable, scan-shared work counter threaded through the recursive preflight.
 */
interface PreflightWork {
  count: number;
}

/**
 * Recursively scan an untrusted value up to MAX_READ_DEPTH WITHOUT recording
 * any value: every level is gated through `proxyGate`, its prototype must be
 * plain, its own-key list is bounded, and every own key is refused when it is
 * prototype-polluting or credential-shaped. Accessor descriptors are refused
 * without invoking the getter; reflection throws are HOSTILE_INPUT refusals,
 * never escaping exceptions. A shared node counter and the parse-time budget
 * bound the total traversal work, so repeated subtrees cannot be walked
 * indefinitely before the budget is consulted.
 */
function preflightScan(
  value: unknown,
  path: string,
  depth: number,
  isProxy: IsProxyDetector,
  clock: DecodeClock,
  work: PreflightWork,
): Result<null> {
  work.count += 1;
  if (work.count > MAX_PREFLIGHT_NODES) {
    return fail(
      "BOUNDS_EXCEEDED",
      path,
      `preflight scan exceeds MAX_PREFLIGHT_NODES (${MAX_PREFLIGHT_NODES}) nodes at ${path}`,
    );
  }
  const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "supabaseSource");
  if (!budget.success) return budget;
  if (depth > MAX_READ_DEPTH) {
    return fail(
      "BOUNDS_EXCEEDED",
      path,
      `nesting depth at ${path} exceeds MAX_READ_DEPTH (${MAX_READ_DEPTH})`,
    );
  }
  if (value === null) return ok(null);
  const valueType = typeof value;
  // Functions are untrusted values too: a Proxy may wrap a function, so the
  // gate must run for functions as well as objects BEFORE anything else.
  if (valueType !== "object" && valueType !== "function") return ok(null);
  const gate = proxyGate(value, path, isProxy);
  if (gate) return err(gate);
  if (valueType === "function") {
    return fail(
      "HOSTILE_INPUT",
      path,
      `refusing a function as non-plain input at ${path}`,
    );
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading the prototype at ${path} (hostile Proxy trap)`,
    );
  }
  if (
    proto !== Object.prototype &&
    proto !== Array.prototype &&
    proto !== null
  ) {
    return fail(
      "HOSTILE_INPUT",
      path,
      `expected a plain object or array at ${path}, got a non-plain prototype`,
    );
  }
  if (Array.isArray(value)) {
    const items = readDenseArray(value, MAX_PREFLIGHT_ROW_ITEMS, path, isProxy);
    if (!items.success) return items;
    for (let i = 0; i < items.value.length; i++) {
      const scanned = preflightScan(
        items.value[i],
        `${path}[${i}]`,
        depth + 1,
        isProxy,
        clock,
        work,
      );
      if (!scanned.success) return scanned;
    }
    return ok(null);
  }
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(value as Record<string, unknown>);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys at ${path} (hostile Proxy trap)`,
    );
  }
  if (names.length > MAX_OBJECT_FIELDS) {
    return fail(
      "BOUNDS_EXCEEDED",
      path,
      `object at ${path} has ${names.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
    );
  }
  for (const key of names) {
    if (POLLUTING_KEYS.has(key)) {
      return fail(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting own key "${safeEcho(key)}" at ${path}`,
      );
    }
    const lowered = key.toLowerCase();
    for (const token of CREDENTIAL_KEY_TOKENS) {
      if (lowered.includes(token)) {
        return fail(
          "HOSTILE_INPUT",
          path,
          `refusing a credential-shaped own key at ${path} (its value is never read)`,
        );
      }
    }
    // Raw unknown keys are never interpolated into paths (they are untrusted
    // and unbounded); only a bounded, sanitized label may be echoed.
    const keyLabel = safeEcho(key);
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(
        value as Record<string, unknown>,
        key,
      );
    } catch {
      return fail(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${keyLabel}" at ${path} (hostile Proxy trap)`,
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return fail(
        "HOSTILE_INPUT",
        `${path}.${keyLabel}`,
        `refusing accessor property at ${path}.${keyLabel} (getters are never invoked)`,
      );
    }
    if (desc.enumerable === false) {
      return fail(
        "HOSTILE_INPUT",
        path,
        `object at ${path} carries the non-enumerable own key "${keyLabel}"`,
      );
    }
    const scanned = preflightScan(
      desc.value,
      `${path}.${keyLabel}`,
      depth + 1,
      isProxy,
      clock,
      work,
    );
    if (!scanned.success) return scanned;
  }
  return ok(null);
}

// ---------------------------------------------------------------------------
// Field readers
// ---------------------------------------------------------------------------

/** Read ONE required own field; absent → MALFORMED_ONTOLOGY. */
function readRequiredField(
  container: unknown,
  key: string,
  path: string,
  isProxy: IsProxyDetector,
): Result<unknown> {
  const value = readOwnDataProperty(container, key, path, isProxy);
  if (!value.success) return value;
  if (value.value === undefined) {
    return fail(
      "MALFORMED_ONTOLOGY",
      `${path}.${key}`,
      `missing required field "${key}" at ${path}.${key}`,
    );
  }
  return ok(value.value);
}

/** Read ONE optional own field; absent → `undefined`. */
function readOptionalField(
  container: unknown,
  key: string,
  path: string,
  isProxy: IsProxyDetector,
): Result<unknown> {
  return readOwnDataProperty(container, key, path, isProxy);
}

/** Read a bounded non-empty string field; wrong types are UNSUPPORTED_TYPE. */
function readStringField(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  if (typeof raw !== "string") {
    return fail(
      "UNSUPPORTED_TYPE",
      path,
      `expected a string at ${path}, got ${raw === null ? "null" : typeof raw}`,
    );
  }
  return readBoundedString(raw, path, isProxy);
}

/** Read a boolean field; wrong types are UNSUPPORTED_TYPE. */
function readBooleanField(raw: unknown, path: string): Result<boolean> {
  if (typeof raw !== "boolean") {
    return fail(
      "UNSUPPORTED_TYPE",
      path,
      `expected a boolean at ${path}, got ${raw === null ? "null" : typeof raw}`,
    );
  }
  return ok(raw);
}

/**
 * Read an `auth`-schema table reference: either a bare identifier (qualified
 * with the `auth.` prefix) or an explicit `auth.<identifier>` qualified name.
 */
function readAuthTableRef(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  const str = readStringField(raw, path, isProxy);
  if (!str.success) return str;
  const value = str.value;
  if (value.includes(".")) {
    if (!/^auth\.[A-Za-z][A-Za-z0-9_]{0,62}$/.test(value)) {
      return fail(
        "INVALID_IDENTIFIER",
        path,
        `table reference at ${path} must match auth.<identifier>`,
      );
    }
    return ok(value);
  }
  const id = readIdentifier(value, path, isProxy);
  if (!id.success) return id;
  return ok(`auth.${id.value}`);
}

/**
 * Read a foreign-key target: a bare identifier (qualified with `auth.`) or a
 * schema-qualified `schema.table` reference kept verbatim.
 */
function readForeignKeyTarget(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  const str = readStringField(raw, path, isProxy);
  if (!str.success) return str;
  const value = str.value;
  if (value.includes(".")) {
    if (
      !/^[A-Za-z][A-Za-z0-9_]{0,62}(\.[A-Za-z][A-Za-z0-9_]{0,62})+$/.test(value)
    ) {
      return fail(
        "INVALID_IDENTIFIER",
        path,
        `foreign-key target at ${path} must match <identifier>[.<identifier>]`,
      );
    }
    return ok(value);
  }
  const id = readIdentifier(value, path, isProxy);
  if (!id.success) return id;
  return ok(`auth.${id.value}`);
}

/** Read an optional policy expression, enforcing the policy byte bound. */
function readPolicyExpression(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  // Policy expressions get their OWN bound (MAX_POLICY_EXPR_BYTES), which is
  // larger than the generic MAX_STRING_LENGTH: readBoundedString would
  // wrongly refuse valid expressions longer than 256 characters, so the
  // byte bound is applied directly instead of the generic string limit.
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  if (typeof raw !== "string" || raw.length === 0) {
    return fail(
      "UNSUPPORTED_TYPE",
      path,
      `expected a non-empty string expression at ${path}, got ${
        raw === null ? "null" : typeof raw
      }`,
    );
  }
  const bytes = utf8ByteLengthBounded(raw, MAX_POLICY_EXPR_BYTES);
  if (bytes > MAX_POLICY_EXPR_BYTES) {
    return fail(
      "BOUNDS_EXCEEDED",
      path,
      `policy expression at ${path} exceeds MAX_POLICY_EXPR_BYTES (${MAX_POLICY_EXPR_BYTES})`,
    );
  }
  return ok(raw);
}

// ---------------------------------------------------------------------------
// Catalog row mapping
// ---------------------------------------------------------------------------

interface ColumnRowFields {
  readonly tableRef: string;
  readonly columnName: string;
  readonly dataType: string;
  readonly isPrimaryKey: boolean;
  readonly foreignKey: SchemaForeignKey | undefined;
}

/** Map one `auth_columns` row to trusted, bounded fields. */
function readColumnRowFields(
  row: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<ColumnRowFields> {
  const schemaRaw = readOptionalField(row, "table_schema", path, isProxy);
  if (!schemaRaw.success) return schemaRaw;
  if (schemaRaw.value !== undefined) {
    const schema = readIdentifier(
      schemaRaw.value,
      `${path}.table_schema`,
      isProxy,
    );
    if (!schema.success) return schema;
    if (schema.value !== "auth") {
      return fail(
        "MALFORMED_ONTOLOGY",
        `${path}.table_schema`,
        `only auth-schema catalog rows are supported, got schema "${safeEcho(schema.value)}"`,
      );
    }
  }

  const tableRaw = readRequiredField(row, "table_name", path, isProxy);
  if (!tableRaw.success) return tableRaw;
  const tableRef = readAuthTableRef(
    tableRaw.value,
    `${path}.table_name`,
    isProxy,
  );
  if (!tableRef.success) return tableRef;

  const columnRaw = readRequiredField(row, "column_name", path, isProxy);
  if (!columnRaw.success) return columnRaw;
  const columnName = readIdentifier(
    columnRaw.value,
    `${path}.column_name`,
    isProxy,
  );
  if (!columnName.success) return columnName;

  const typeRaw = readRequiredField(row, "data_type", path, isProxy);
  if (!typeRaw.success) return typeRaw;
  const dataType = readStringField(typeRaw.value, `${path}.data_type`, isProxy);
  if (!dataType.success) return dataType;

  const pkRaw = readOptionalField(row, "is_primary_key", path, isProxy);
  if (!pkRaw.success) return pkRaw;
  let isPrimaryKey = false;
  if (pkRaw.value !== undefined) {
    const pk = readBooleanField(pkRaw.value, `${path}.is_primary_key`);
    if (!pk.success) return pk;
    isPrimaryKey = pk.value;
  }

  const fkTableRaw = readOptionalField(row, "referenced_table", path, isProxy);
  if (!fkTableRaw.success) return fkTableRaw;
  const fkColumnRaw = readOptionalField(
    row,
    "referenced_column",
    path,
    isProxy,
  );
  if (!fkColumnRaw.success) return fkColumnRaw;
  let foreignKey: SchemaForeignKey | undefined;
  if (fkTableRaw.value !== undefined || fkColumnRaw.value !== undefined) {
    if (fkTableRaw.value === undefined || fkColumnRaw.value === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        path,
        `referenced_table and referenced_column must be supplied together at ${path}`,
      );
    }
    const toTable = readForeignKeyTarget(
      fkTableRaw.value,
      `${path}.referenced_table`,
      isProxy,
    );
    if (!toTable.success) return toTable;
    const toColumn = readIdentifier(
      fkColumnRaw.value,
      `${path}.referenced_column`,
      isProxy,
    );
    if (!toColumn.success) return toColumn;
    foreignKey = {
      from_column: columnName.value,
      to_table: toTable.value,
      to_column: toColumn.value,
    };
  }

  return ok({
    tableRef: tableRef.value,
    columnName: columnName.value,
    dataType: dataType.value,
    isPrimaryKey,
    foreignKey,
  });
}

interface PolicyRowFields {
  readonly targetTable: string;
  readonly policyName: string;
  readonly matchedTenantClaim: boolean;
  readonly matchedAuthUid: boolean;
}

/**
 * Map one `pg_policies` row to trusted fields, strictly pattern-matching the
 * expression text for `auth.uid()` and tenant-claim references. The matched
 * text is DISCARDED — only the two booleans survive this function.
 */
function readPolicyRowFields(
  row: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<PolicyRowFields> {
  const schemaRaw = readRequiredField(row, "schemaname", path, isProxy);
  if (!schemaRaw.success) return schemaRaw;
  const schema = readIdentifier(schemaRaw.value, `${path}.schemaname`, isProxy);
  if (!schema.success) return schema;

  const tableRaw = readRequiredField(row, "tablename", path, isProxy);
  if (!tableRaw.success) return tableRaw;
  const table = readIdentifier(tableRaw.value, `${path}.tablename`, isProxy);
  if (!table.success) return table;

  const nameRaw = readRequiredField(row, "policyname", path, isProxy);
  if (!nameRaw.success) return nameRaw;
  const policyName = readIdentifier(
    nameRaw.value,
    `${path}.policyname`,
    isProxy,
  );
  if (!policyName.success) return policyName;

  const cmdRaw = readRequiredField(row, "cmd", path, isProxy);
  if (!cmdRaw.success) return cmdRaw;
  const cmd = readStringField(cmdRaw.value, `${path}.cmd`, isProxy);
  if (!cmd.success) return cmd;

  let matchedTenantClaim = false;
  let matchedAuthUid = false;
  for (const key of ["qual", "with_check"] as const) {
    const exprRaw = readOptionalField(row, key, path, isProxy);
    if (!exprRaw.success) return exprRaw;
    // A policy with no `qual` / `with_check` serializes the column as SQL
    // NULL: treat `null` exactly like an absent expression, otherwise a valid
    // catalog export is refused as an unsupported type.
    if (exprRaw.value === undefined || exprRaw.value === null) continue;
    const expr = readPolicyExpression(exprRaw.value, `${path}.${key}`, isProxy);
    if (!expr.success) return expr;
    if (TENANT_CLAIM_RE.test(expr.value)) matchedTenantClaim = true;
    if (AUTH_UID_RE.test(expr.value)) matchedAuthUid = true;
  }
  // The expression strings above are function-local and never escape.

  return ok({
    targetTable: `${schema.value}.${table.value}`,
    policyName: policyName.value,
    matchedTenantClaim,
    matchedAuthUid,
  });
}

interface BucketRowFields {
  readonly id: string;
  readonly name: string;
  readonly isPublic: boolean;
}

/** Map one `storage.buckets` metadata row to trusted, bounded fields. */
function readBucketRowFields(
  row: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<BucketRowFields> {
  const idRaw = readRequiredField(row, "id", path, isProxy);
  if (!idRaw.success) return idRaw;
  const id = readIdentifier(idRaw.value, `${path}.id`, isProxy);
  if (!id.success) return id;

  const nameRaw = readRequiredField(row, "name", path, isProxy);
  if (!nameRaw.success) return nameRaw;
  const name = readStringField(nameRaw.value, `${path}.name`, isProxy);
  if (!name.success) return name;

  const publicRaw = readRequiredField(row, "public", path, isProxy);
  if (!publicRaw.success) return publicRaw;
  const isPublic = readBooleanField(publicRaw.value, `${path}.public`);
  if (!isPublic.success) return isPublic;

  return ok({ id: id.value, name: name.value, isPublic: isPublic.value });
}

// ---------------------------------------------------------------------------
// Policy expression pattern matching (match and DISCARD — never retained)
// ---------------------------------------------------------------------------

// Unquoted SQL identifiers are case-insensitive, so `AUTH.UID()` must match
// too — while retaining strict function-call shape (no bare `auth.uid`).
const AUTH_UID_RE = /auth\.uid\s*\(\s*\)/i;
const TENANT_CLAIM_RE =
  /tenant_id|app\.tenant_id|auth\.jwt\s*\(\s*\)|current_setting\s*\(\s*'app\.tenant_id'/i;

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Validate the untrusted `options` bag AFTER the Proxy gate: the detector now
 * comes from the caller (outside the bag), so the bag is gated before any
 * reflection, then every own key is validated descriptor-only (plainness,
 * pollution, credential shape, accessors, non-enumerables, and the
 * MAX_OBJECT_FIELDS bound) before the allowed `now` field is read.
 */
function validateClockOptions(
  options: ReadSupabaseSourceOptions | undefined,
  isProxy: IsProxyDetector,
): Result<(() => number) | undefined> {
  // typeof on a Proxy never runs a trap, so the coarse type check is safe;
  // the Proxy gate MUST run before any further reflection — including
  // Array.isArray, which THROWS on a revoked Proxy (no-throw contract).
  if (
    options === undefined ||
    options === null ||
    typeof options !== "object"
  ) {
    return fail(
      "HOSTILE_INPUT",
      "options",
      `options must be a plain object, not ${
        options === undefined
          ? "undefined"
          : options === null
            ? "null"
            : typeof options
      }`,
    );
  }
  // Gate the bag BEFORE any reflection on it (Array.isArray included).
  const gate = proxyGate(options, "options", isProxy);
  if (gate) return err(gate);
  let isArray: boolean;
  try {
    isArray = Array.isArray(options);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "reflection threw while inspecting options (hostile or revoked Proxy)",
    );
  }
  if (isArray) {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "options must be a plain object, not an array",
    );
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(options);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "reflection threw while reading the prototype at options (hostile Proxy trap)",
    );
  }
  if (proto !== Object.prototype && proto !== null) {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "options must be a plain object, not a non-plain prototype",
    );
  }
  const polluting = refusePollutingOwnKeys(options, "options");
  if (!polluting.success) return polluting;
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(options as Record<string, unknown>);
  } catch {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "reflection threw while enumerating the own keys at options (hostile Proxy trap)",
    );
  }
  if (names.length > MAX_OBJECT_FIELDS) {
    return fail(
      "BOUNDS_EXCEEDED",
      "options",
      `options has ${names.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
    );
  }
  let now: unknown;
  for (const key of names) {
    // Credential-shaped keys are refused FIRST, without echoing their names.
    const lowered = key.toLowerCase();
    for (const token of CREDENTIAL_KEY_TOKENS) {
      if (lowered.includes(token)) {
        return fail(
          "HOSTILE_INPUT",
          "options",
          "refusing a credential-shaped own key at options (its value is never read)",
        );
      }
    }
    // Strict allowlist: the bag accepts exactly one key (`now`). Unknown
    // keys are refused, never silently ignored.
    if (key !== "now") {
      return fail(
        "HOSTILE_INPUT",
        "options",
        `refusing the unsupported own key "${safeEcho(key)}" at options (only "now" is supported)`,
      );
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(
        options as unknown as Record<string, unknown>,
        key,
      );
    } catch {
      return fail(
        "HOSTILE_INPUT",
        "options",
        "reflection threw while reading an own key at options (hostile Proxy trap)",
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
    if (desc.enumerable === false) {
      return fail(
        "HOSTILE_INPUT",
        "options",
        `options carries the non-enumerable own key "${key}"`,
      );
    }
    if (key === "now") now = desc.value;
  }
  if (now !== undefined && typeof now !== "function") {
    return fail(
      "HOSTILE_INPUT",
      "options",
      'field "now" of options must be a function when present',
    );
  }
  // A Proxy may wrap a function: gate the clock BEFORE it is ever invoked
  // by buildClock.
  if (now !== undefined) {
    const nowGate = proxyGate(now, "options.now", isProxy);
    if (nowGate) return err(nowGate);
  }
  return ok(now as (() => number) | undefined);
}

/**
 * Read a caller-supplied, read-only Supabase Postgres catalog export into a
 * deterministic `SchemaSnapshot` plus review-only tenancy and access
 * proposals. Pure: no I/O, no `node:*` imports, and `.architecture/ontology.yaml`
 * is never mutated. Every refusal is a typed `OntologyCodecError` — never a
 * thrown exception — and no sample value, credential value, or policy
 * expression text is ever echoed.
 *
 * The `isProxy` detector is supplied OUTSIDE the untrusted `options` bag so
 * the bag can be Proxy-gated before any reflection touches it.
 */
export function readSupabaseSource(
  input: unknown,
  isProxy: IsProxyDetector,
  options: ReadSupabaseSourceOptions,
): Result<SupabaseSourceReadResult> {
  // Fail closed without a usable detector: without it we cannot distinguish
  // a transparent Proxy from plain data, so every input is refused.
  if (typeof isProxy !== "function") {
    return fail(
      "HOSTILE_INPUT",
      "options",
      "a function isProxy detector is required (fail closed without one)",
    );
  }
  const nowResult = validateClockOptions(options, isProxy);
  if (!nowResult.success) return nowResult;

  const clockResult = buildClock(nowResult.value ?? Date.now);
  if (!clockResult.success) return clockResult;
  const clock: DecodeClock = clockResult.value;
  const initialBudget = checkBudget(
    clock,
    MAX_PARSE_BUDGET_MS,
    "supabaseSource",
  );
  if (!initialBudget.success) return initialBudget;

  // Root preflight: gate, plainness, own-key, credential, and depth scan
  // across the WHOLE payload before any allowlisted field is read, under a
  // shared node/work counter and the parse-time budget.
  const work: PreflightWork = { count: 0 };
  const rootScan = preflightScan(
    input,
    "supabaseSource",
    1,
    isProxy,
    clock,
    work,
  );
  if (!rootScan.success) return rootScan;
  const polluting = refusePollutingOwnKeys(input, "supabaseSource");
  if (!polluting.success) return polluting;

  // -- source -----------------------------------------------------------------
  const sourceRaw = readRequiredField(
    input,
    "source",
    "supabaseSource",
    isProxy,
  );
  if (!sourceRaw.success) return sourceRaw;
  const source = readStringField(
    sourceRaw.value,
    "supabaseSource.source",
    isProxy,
  );
  if (!source.success) return source;

  // -- auth_columns -----------------------------------------------------------
  const authColumnsRaw = readRequiredField(
    input,
    "auth_columns",
    "supabaseSource",
    isProxy,
  );
  if (!authColumnsRaw.success) return authColumnsRaw;
  const authColumns = readDenseArray(
    authColumnsRaw.value,
    MAX_PREFLIGHT_ROW_ITEMS,
    "supabaseSource.auth_columns",
    isProxy,
  );
  if (!authColumns.success) return authColumns;

  interface TableGroup {
    columns: SchemaColumn[];
    primaryKey: string[];
    foreignKeys: SchemaForeignKey[];
  }
  const tables = new Map<string, TableGroup>();
  const seenColumns = new Map<string, Set<string>>();
  for (let i = 0; i < authColumns.value.length; i++) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "supabaseSource");
    if (!budget.success) return budget;
    const path = `supabaseSource.auth_columns[${i}]`;
    const mapped = readColumnRowFields(authColumns.value[i], path, isProxy);
    if (!mapped.success) return mapped;
    const fields = mapped.value;
    let group = tables.get(fields.tableRef);
    if (group === undefined) {
      if (tables.size >= MAX_SUPABASE_AUTH_TABLES) {
        return fail(
          "BOUNDS_EXCEEDED",
          "supabaseSource.auth_columns",
          `catalog exceeds MAX_SUPABASE_AUTH_TABLES (${MAX_SUPABASE_AUTH_TABLES})`,
        );
      }
      group = { columns: [], primaryKey: [], foreignKeys: [] };
      tables.set(fields.tableRef, group);
      seenColumns.set(fields.tableRef, new Set());
    }
    const columnNames = seenColumns.get(fields.tableRef);
    if (columnNames === undefined) {
      return fail(
        "MALFORMED_ONTOLOGY",
        path,
        "internal grouping invariant violated",
      );
    }
    if (columnNames.has(fields.columnName)) {
      return fail(
        "DUPLICATE_NAME",
        `${path}.column_name`,
        `duplicate column name "${fields.columnName}" in table "${fields.tableRef}"`,
      );
    }
    columnNames.add(fields.columnName);
    if (group.columns.length >= MAX_COLUMNS_PER_TABLE) {
      return fail(
        "BOUNDS_EXCEEDED",
        path,
        `table "${fields.tableRef}" exceeds MAX_COLUMNS_PER_TABLE (${MAX_COLUMNS_PER_TABLE})`,
      );
    }
    group.columns.push({ name: fields.columnName, type: fields.dataType });
    if (fields.isPrimaryKey) group.primaryKey.push(fields.columnName);
    if (fields.foreignKey !== undefined) {
      group.foreignKeys.push(fields.foreignKey);
    }
  }

  // -- policies ---------------------------------------------------------------
  const policiesRaw = readOptionalField(
    input,
    "policies",
    "supabaseSource",
    isProxy,
  );
  if (!policiesRaw.success) return policiesRaw;
  let policyRows: readonly unknown[] = [];
  if (policiesRaw.value !== undefined) {
    const rows = readDenseArray(
      policiesRaw.value,
      MAX_SUPABASE_POLICIES,
      "supabaseSource.policies",
      isProxy,
    );
    if (!rows.success) return rows;
    policyRows = rows.value;
  }

  const proposalKey = (proposal: SupabaseTenancyAccessProposal): string =>
    serializeBriefJson({
      claim: proposal.claim ?? null,
      evidence_kind: proposal.evidence_kind,
      kind: proposal.kind,
      target_table: proposal.target_table,
    });
  const seenProposals = new Map<string, number>();
  const proposals: SupabaseTenancyAccessProposal[] = [];
  const pushProposal = (
    proposal: SupabaseTenancyAccessProposal,
  ): Result<null> => {
    const key = proposalKey(proposal);
    const existingIndex = seenProposals.get(key);
    if (existingIndex !== undefined) {
      // Duplicate proposal: resolve deterministically by keeping the
      // lexicographically smallest provenance, so that row order never
      // changes the serialized review.
      const candidate = serializeBriefJson(proposal.provenance);
      const existing = serializeBriefJson(proposals[existingIndex].provenance);
      if (candidate < existing) proposals[existingIndex] = proposal;
      return ok(null);
    }
    if (proposals.length >= MAX_PROPOSALS) {
      return fail(
        "BOUNDS_EXCEEDED",
        "supabaseSource",
        `catalog exceeds MAX_PROPOSALS (${MAX_PROPOSALS})`,
      );
    }
    seenProposals.set(key, proposals.length);
    proposals.push(proposal);
    return ok(null);
  };

  for (let i = 0; i < policyRows.length; i++) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "supabaseSource");
    if (!budget.success) return budget;
    const path = `supabaseSource.policies[${i}]`;
    const mapped = readPolicyRowFields(policyRows[i], path, isProxy);
    if (!mapped.success) return mapped;
    const fields = mapped.value;
    // Provenance must be order-independent: the row array index would make
    // the serialized review change when policy rows are reordered. The
    // validated policy identifier is a stable, structural locator instead.
    const provenancePath = `supabaseSource.policies.${fields.policyName}`;
    if (fields.matchedTenantClaim) {
      const pushed = pushProposal({
        kind: "tenancy",
        status: "pending",
        target_table: fields.targetTable,
        claim: DEFAULT_TENANT_CLAIM,
        evidence_kind: "tenant_claim_in_policy",
        provenance: { source: source.value, path: provenancePath },
      });
      if (!pushed.success) return pushed;
    }
    if (fields.matchedAuthUid) {
      const pushed = pushProposal({
        kind: "access",
        status: "pending",
        target_table: fields.targetTable,
        evidence_kind: "auth_uid_in_policy",
        provenance: { source: source.value, path: provenancePath },
      });
      if (!pushed.success) return pushed;
    }
  }

  // -- buckets ----------------------------------------------------------------
  const bucketsRaw = readOptionalField(
    input,
    "buckets",
    "supabaseSource",
    isProxy,
  );
  if (!bucketsRaw.success) return bucketsRaw;
  let bucketRows: readonly unknown[] = [];
  if (bucketsRaw.value !== undefined) {
    const rows = readDenseArray(
      bucketsRaw.value,
      MAX_SUPABASE_BUCKETS,
      "supabaseSource.buckets",
      isProxy,
    );
    if (!rows.success) return rows;
    bucketRows = rows.value;
  }
  const bucketColumns: SchemaColumn[] = [
    { name: "id", type: "text" },
    { name: "name", type: "text" },
    { name: "public", type: "boolean" },
  ];
  // The COMBINED snapshot must stay within the 64-table discovery cap
  // (MAX_DISCOVERY_TABLES): adding the structural storage.buckets table on
  // top of a full set of auth tables would produce a 65-table snapshot that
  // downstream consumers refuse, so refuse the input here instead.
  if (bucketRows.length > 0 && tables.size >= MAX_SUPABASE_AUTH_TABLES) {
    return fail(
      "BOUNDS_EXCEEDED",
      "supabaseSource.buckets",
      `adding the storage.buckets table would exceed the combined snapshot cap of MAX_SUPABASE_AUTH_TABLES (${MAX_SUPABASE_AUTH_TABLES}) tables`,
    );
  }
  const seenBucketIds = new Set<string>();
  for (let i = 0; i < bucketRows.length; i++) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "supabaseSource");
    if (!budget.success) return budget;
    const path = `supabaseSource.buckets[${i}]`;
    const mapped = readBucketRowFields(bucketRows[i], path, isProxy);
    if (!mapped.success) return mapped;
    if (seenBucketIds.has(mapped.value.id)) {
      return fail(
        "DUPLICATE_NAME",
        `${path}.id`,
        `duplicate bucket id "${mapped.value.id}"`,
      );
    }
    seenBucketIds.add(mapped.value.id);
  }
  if (bucketRows.length > 0) {
    const pushed = pushProposal({
      kind: "access",
      status: "pending",
      target_table: "storage.buckets",
      evidence_kind: "bucket_metadata",
      provenance: { source: source.value, path: "supabaseSource.buckets" },
    });
    if (!pushed.success) return pushed;
  }

  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "supabaseSource");
  if (!finalBudget.success) return finalBudget;

  // -- snapshot ---------------------------------------------------------------
  const snapshotTables: SchemaTable[] = [];
  for (const [name, group] of tables) {
    snapshotTables.push({
      name,
      columns: [...group.columns].sort((a, b) =>
        compareCodePoint(a.name, b.name),
      ),
      ...(group.primaryKey.length > 0
        ? { primary_key: [...group.primaryKey].sort(compareCodePoint) }
        : {}),
      ...(group.foreignKeys.length > 0
        ? {
            foreign_keys: [...group.foreignKeys].sort(
              (a, b) =>
                compareCodePoint(a.from_column, b.from_column) ||
                compareCodePoint(a.to_table, b.to_table) ||
                compareCodePoint(a.to_column, b.to_column),
            ),
          }
        : {}),
    });
  }
  if (bucketRows.length > 0) {
    snapshotTables.push({
      name: "storage.buckets",
      columns: bucketColumns,
    });
  }

  // -- tenancy: auth.users presence -------------------------------------------
  if (tables.has("auth.users")) {
    const pushed = pushProposal({
      kind: "tenancy",
      status: "pending",
      target_table: "auth.users",
      claim: DEFAULT_TENANT_CLAIM,
      evidence_kind: "auth_users_table",
      provenance: { source: source.value, path: "supabaseSource.auth_columns" },
    });
    if (!pushed.success) return pushed;
  }

  proposals.sort(
    (a, b) =>
      compareCodePoint(a.target_table, b.target_table) ||
      compareCodePoint(a.kind, b.kind) ||
      compareCodePoint(a.evidence_kind, b.evidence_kind) ||
      compareCodePoint(a.claim ?? "", b.claim ?? ""),
  );

  const snapshot: SchemaSnapshot = {
    source: source.value,
    tables: [...snapshotTables].sort((a, b) =>
      compareCodePoint(a.name, b.name),
    ),
  };
  const review: SupabaseProposalReviewDocument = {
    schema_version: "1.0",
    target: LINK_PROPOSAL_REVIEW_TARGET,
    data_only_notice: DISCOVERY_DATA_ONLY_NOTICE,
    proposals,
  };
  return ok({ snapshot, review });
}

/** Deterministic, byte-stable serialization of a Supabase review document. */
export function serializeSupabaseSourceReview(
  review: SupabaseProposalReviewDocument,
): string {
  return serializeBriefJson(review);
}
