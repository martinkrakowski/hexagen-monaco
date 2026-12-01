// packages/ontology/src/core/LinkProposals.ts
//
// HXO15 slice 1: pure, environment-agnostic decode of an untrusted
// `SchemaSnapshot` (structural metadata only — never sample values) and
// deterministic LINK proposal generation into a code-point-sorted review
// document. ZERO `node:*`, filesystem, or network imports — this file is
// portable to a browser, a worker, or a Node process (layer rule: core/ is
// pure).
//
// Trust boundary: the snapshot is decoded through the allowlist-only
// primitives (`readOwnDataProperty` + `readDenseArray` + `readIdentifier` +
// `readBoundedString`). `readPlainObject` is NEVER called here — it copies
// every own key, which would touch hostile `sample_values` / `rows` /
// `examples` payloads. Unknown keys are ignored: they are never read, never
// invoked, and never copied. Own keys named `__proto__`, `constructor` or
// `prototype` are refused by direct descriptor lookup.

import {
  err,
  isValidated,
  markValidated,
  ok,
  OntologyCodecError,
  type IsProxyDetector,
  type OntologyDocument,
  type OntologyEntity,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_IDENTITY_KEYS,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readIdentifier,
  readOwnDataProperty,
  safeEcho,
} from "./OntologyCodec.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Bounds (mirrors the OD4 hostile-input limits relevant to this slice)
// ---------------------------------------------------------------------------

/** Hard cap on tables per decoded snapshot. */
export const MAX_DISCOVERY_TABLES = 64;

/** Hard cap on columns per table and foreign keys per table. */
export const MAX_COLUMNS_PER_TABLE = 64;

/** Hard cap on proposals emitted by one `proposeLinks` run. */
export const MAX_PROPOSALS = 128;

/** Hard cap on merged evidence entries per proposal. */
export const MAX_EVIDENCE_PER_PROPOSAL = 8;

/** Hard wall-clock budget for one decode (milliseconds). */
export const MAX_PARSE_BUDGET_MS = 2_000;

/**
 * Local data-only notice for the review file. Deliberately NOT imported from
 * `WorkOrderTarget.ts` (whose `DATA_ONLY_NOTICE` is module-private and scoped
 * to work orders): the discovery review states its own data-only contract.
 */
export const DISCOVERY_DATA_ONLY_NOTICE =
  "Discovery review data: structural metadata only. No sample values, record " +
  "values, or cell contents are present in this file, and no ontology " +
  "mutation is performed without explicit human acceptance.";

/** Review-file target path (OD3). */
export const LINK_PROPOSAL_REVIEW_TARGET =
  ".architecture/ontology.discovery-review.json";

// ---------------------------------------------------------------------------
// Snapshot AST (exported for HXO16)
// ---------------------------------------------------------------------------

export interface SchemaColumn {
  readonly name: string;
  readonly type: string;
}

export interface SchemaForeignKey {
  readonly from_column: string;
  readonly to_table: string;
  readonly to_column: string;
}

export interface SchemaTable {
  readonly name: string;
  readonly columns: readonly SchemaColumn[];
  readonly primary_key?: readonly string[];
  readonly foreign_keys?: readonly SchemaForeignKey[];
}

export interface SchemaSnapshot {
  readonly source: string;
  readonly tables: readonly SchemaTable[];
}

// ---------------------------------------------------------------------------
// Proposals
// ---------------------------------------------------------------------------

export type LinkEvidenceKind = "declared_key" | "name_match";

export interface LinkProposalEvidence {
  readonly kind: LinkEvidenceKind;
  readonly from_column: string;
  readonly to_column: string;
  /** Deterministic citation of where the evidence was observed. */
  readonly detail: string;
}

export type LinkProposalStatus = "pending" | "accepted" | "rejected";

export interface LinkProposalJoin {
  readonly from_field: string;
  readonly to_field: string;
}

export interface LinkProposalProvenance {
  /** Snapshot source identifier the proposal was derived from. */
  readonly source: string;
  /** Bounded path of the observation inside the snapshot. */
  readonly path: string;
}

export interface LinkProposal {
  readonly from: string;
  readonly to: string;
  readonly join: LinkProposalJoin;
  readonly evidence: readonly LinkProposalEvidence[];
  readonly score: number;
  readonly status: LinkProposalStatus;
  readonly provenance: LinkProposalProvenance;
}

export interface LinkProposalReviewDocument {
  readonly schema_version: "1.0";
  readonly target: string;
  readonly data_only_notice: string;
  readonly proposals: readonly LinkProposal[];
}

export interface SchemaSnapshotDecodeOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED at runtime. */
  readonly isProxy?: IsProxyDetector;
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface ProposeLinksOptions {
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Allowlist boundary helpers
// ---------------------------------------------------------------------------

const POLLUTING_NAMES: readonly string[] = [
  "__proto__",
  "constructor",
  "prototype",
];

/**
 * Refuse an untrusted object that carries an OWN key named `__proto__`,
 * `constructor` or `prototype`, checked by direct descriptor lookup (never by
 * enumerating arbitrary keys). Reflection that throws is a HOSTILE_INPUT
 * refusal, never an escaping exception.
 */
export function refusePollutingOwnKeys(
  obj: unknown,
  path: string,
  isProxy?: IsProxyDetector,
): Result<null> {
  if (obj === null || typeof obj !== "object") return ok(null);
  // Fail-closed Proxy gate BEFORE any descriptor read: when a detector is
  // supplied, a Proxy (or a detector that throws) is refused here, so
  // `Object.getOwnPropertyDescriptor` below can never reach a hostile trap.
  if (isProxy !== undefined) {
    const gate = proxyGate(obj, path, isProxy);
    if (gate) return err(gate);
  }
  for (const key of POLLUTING_NAMES) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(obj, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while probing "${key}" at ${path} (hostile Proxy trap)`,
        ),
      );
    }
    if (desc !== undefined) {
      return err(
        new OntologyCodecError(
          "PROTOTYPE_POLLUTION",
          path,
          `refusing own key "${key}" at ${path}`,
        ),
      );
    }
  }
  return ok(null);
}

export interface DecodeClock {
  readonly now: () => number;
  readonly startMs: number;
}

/**
 * Validate the injected `options` bag of a public entry point: the bag must be
 * a plain non-null object (or `undefined` when the entry point allows it), its
 * fields are read through own descriptors only (accessors and throwing
 * reflection are refused), and the injected ports must be functions when
 * present. `requireIsProxy` marks entry points whose `isProxy` detector is
 * REQUIRED at runtime (e.g. `decodeSchemaSnapshot`).
 */
export function validateOptions(
  options: unknown,
  path: string,
  requireIsProxy: boolean,
): Result<{
  isProxy: IsProxyDetector | undefined;
  now: (() => number) | undefined;
}> {
  if (options === undefined) {
    if (requireIsProxy) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path} is required and must be a plain object with a function isProxy detector`,
        ),
      );
    }
    return ok({ isProxy: undefined, now: undefined });
  }
  if (
    options === null ||
    typeof options !== "object" ||
    Array.isArray(options)
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object, not ${options === null ? "null" : Array.isArray(options) ? "an array" : typeof options}`,
      ),
    );
  }
  const bag = options as object;
  const polluting = refusePollutingOwnKeys(bag, path);
  if (!polluting.success) return polluting;
  let isProxy: unknown;
  let now: unknown;
  for (const key of ["isProxy", "now"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "${key}" at ${path}`,
        ),
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `field "${key}" of ${path} is an accessor (getters are never invoked)`,
        ),
      );
    }
    if (key === "isProxy") isProxy = desc.value;
    else now = desc.value;
  }
  if (requireIsProxy && typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector`,
      ),
    );
  }
  if (now !== undefined && typeof now !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.now must be a function clock when provided`,
      ),
    );
  }
  return ok({
    isProxy: isProxy as IsProxyDetector | undefined,
    now: now as (() => number) | undefined,
  });
}

/** Build the decode clock, refusing a throwing or non-finite injected clock. */
export function buildClock(nowFn: () => number): Result<DecodeClock> {
  let startMs: number;
  try {
    startMs = nowFn();
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "timeout",
        "the injected clock threw while reading the start time",
      ),
    );
  }
  if (!Number.isFinite(startMs)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "timeout",
        "the injected clock returned a non-finite start time",
      ),
    );
  }
  return ok({ now: nowFn, startMs });
}

export function checkBudget(
  clock: DecodeClock,
  budgetMs: number,
  path: string,
): Result<null> {
  let elapsed: number;
  try {
    elapsed = clock.now() - clock.startMs;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "the injected clock threw while reading the time budget",
      ),
    );
  }
  if (!Number.isFinite(elapsed) || elapsed > budgetMs) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `injected clock exceeded the parse budget (${budgetMs} ms)`,
      ),
    );
  }
  return ok(null);
}

/** Read ONE required own field, refusing absence and accessors. */
function readRequiredField(
  container: unknown,
  key: string,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<unknown> {
  const value = readOwnDataProperty(container, key, path, isProxy);
  if (!value.success) return value;
  if (value.value === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `missing required field "${key}" at ${path}`,
      ),
    );
  }
  return ok(value.value);
}

/** Read ONE optional own field (absent becomes `undefined`). */
function readOptionalField(
  container: unknown,
  key: string,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<unknown> {
  return readOwnDataProperty(container, key, path, isProxy);
}

// ---------------------------------------------------------------------------
// decodeSchemaSnapshot
// ---------------------------------------------------------------------------

/**
 * Decode an untrusted, already-parsed `SchemaSnapshot` through the
 * allowlist-only boundary. Only `source`, `tables`, and the per-table
 * `name` / `columns` / `primary_key` / `foreign_keys` fields (and the
 * per-column / per-foreign-key fields) are ever read. Unknown keys —
 * including `sample_values`, `rows` and `examples` — are ignored, never
 * invoked, and never copied. Every failure is a typed `Result` refusal.
 */
export function decodeSchemaSnapshot(
  raw: unknown,
  options: SchemaSnapshotDecodeOptions,
): Result<Validated<SchemaSnapshot>> {
  const validatedOptions = validateOptions(
    options,
    "decodeSchemaSnapshot.options",
    true,
  );
  if (!validatedOptions.success) return validatedOptions;
  const isProxy = validatedOptions.value.isProxy;
  const nowFn = validatedOptions.value.now ?? Date.now;
  const clockResult = buildClock(nowFn);
  if (!clockResult.success) return clockResult;
  const clock = clockResult.value;

  if (raw === null || typeof raw !== "object") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "snapshot",
        `expected a snapshot object at snapshot, got ${raw === null ? "null" : typeof raw}`,
      ),
    );
  }

  const rootRefused = refusePollutingOwnKeys(raw, "snapshot", isProxy);
  if (!rootRefused.success) return rootRefused;

  const sourceRaw = readRequiredField(
    raw,
    "source",
    "snapshot.source",
    isProxy,
  );
  if (!sourceRaw.success) return sourceRaw;
  const source = readBoundedString(sourceRaw.value, "snapshot.source", isProxy);
  if (!source.success) return source;

  const tablesRaw = readRequiredField(
    raw,
    "tables",
    "snapshot.tables",
    isProxy,
  );
  if (!tablesRaw.success) return tablesRaw;
  const tablesList = readDenseArray(
    tablesRaw.value,
    MAX_DISCOVERY_TABLES,
    "snapshot.tables",
    isProxy,
  );
  if (!tablesList.success) return tablesList;
  const tablesArrayRefused = refusePollutingOwnKeys(
    tablesList.value,
    "snapshot.tables",
    isProxy,
  );
  if (!tablesArrayRefused.success) return tablesArrayRefused;

  const tables: SchemaTable[] = [];
  for (let i = 0; i < tablesList.value.length; i++) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const tablePath = `snapshot.tables[${i}]`;
    const table = tablesList.value[i];
    const tableRefused = refusePollutingOwnKeys(table, tablePath, isProxy);
    if (!tableRefused.success) return tableRefused;

    const nameRaw = readRequiredField(
      table,
      "name",
      `${tablePath}.name`,
      isProxy,
    );
    if (!nameRaw.success) return nameRaw;
    const name = readIdentifier(nameRaw.value, `${tablePath}.name`, isProxy);
    if (!name.success) return name;

    const columnsRaw = readRequiredField(
      table,
      "columns",
      `${tablePath}.columns`,
      isProxy,
    );
    if (!columnsRaw.success) return columnsRaw;
    const columnsList = readDenseArray(
      columnsRaw.value,
      MAX_COLUMNS_PER_TABLE,
      `${tablePath}.columns`,
      isProxy,
    );
    if (!columnsList.success) return columnsList;
    const columnsArrayRefused = refusePollutingOwnKeys(
      columnsList.value,
      `${tablePath}.columns`,
      isProxy,
    );
    if (!columnsArrayRefused.success) return columnsArrayRefused;

    const columns: SchemaColumn[] = [];
    for (let c = 0; c < columnsList.value.length; c++) {
      const columnPath = `${tablePath}.columns[${c}]`;
      const column = columnsList.value[c];
      const columnRefused = refusePollutingOwnKeys(column, columnPath, isProxy);
      if (!columnRefused.success) return columnRefused;

      const columnNameRaw = readRequiredField(
        column,
        "name",
        `${columnPath}.name`,
        isProxy,
      );
      if (!columnNameRaw.success) return columnNameRaw;
      const columnName = readIdentifier(
        columnNameRaw.value,
        `${columnPath}.name`,
        isProxy,
      );
      if (!columnName.success) return columnName;

      const columnTypeRaw = readRequiredField(
        column,
        "type",
        `${columnPath}.type`,
        isProxy,
      );
      if (!columnTypeRaw.success) return columnTypeRaw;
      const columnType = readBoundedString(
        columnTypeRaw.value,
        `${columnPath}.type`,
        isProxy,
      );
      if (!columnType.success) return columnType;

      columns.push({ name: columnName.value, type: columnType.value });
    }

    // Budget wall after column processing.
    const afterColumns = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!afterColumns.success) return afterColumns;

    // Optional declared primary key.
    let primary_key: readonly string[] | undefined;
    const primaryKeyRaw = readOptionalField(
      table,
      "primary_key",
      `${tablePath}.primary_key`,
      isProxy,
    );
    if (!primaryKeyRaw.success) return primaryKeyRaw;
    if (primaryKeyRaw.value !== undefined) {
      const primaryKeyList = readDenseArray(
        primaryKeyRaw.value,
        MAX_IDENTITY_KEYS,
        `${tablePath}.primary_key`,
        isProxy,
      );
      if (!primaryKeyList.success) return primaryKeyList;
      const primaryKeyArrayRefused = refusePollutingOwnKeys(
        primaryKeyList.value,
        `${tablePath}.primary_key`,
        isProxy,
      );
      if (!primaryKeyArrayRefused.success) return primaryKeyArrayRefused;
      const keys: string[] = [];
      for (let k = 0; k < primaryKeyList.value.length; k++) {
        const keyPath = `${tablePath}.primary_key[${k}]`;
        const key = readIdentifier(primaryKeyList.value[k], keyPath, isProxy);
        if (!key.success) return key;
        keys.push(key.value);
      }
      primary_key = keys;
    }

    // Optional declared foreign keys.
    let foreign_keys: readonly SchemaForeignKey[] | undefined;
    const foreignKeysRaw = readOptionalField(
      table,
      "foreign_keys",
      `${tablePath}.foreign_keys`,
      isProxy,
    );
    if (!foreignKeysRaw.success) return foreignKeysRaw;
    if (foreignKeysRaw.value !== undefined) {
      const foreignKeysList = readDenseArray(
        foreignKeysRaw.value,
        MAX_COLUMNS_PER_TABLE,
        `${tablePath}.foreign_keys`,
        isProxy,
      );
      if (!foreignKeysList.success) return foreignKeysList;
      const foreignKeysArrayRefused = refusePollutingOwnKeys(
        foreignKeysList.value,
        `${tablePath}.foreign_keys`,
        isProxy,
      );
      if (!foreignKeysArrayRefused.success) return foreignKeysArrayRefused;
      const fks: SchemaForeignKey[] = [];
      for (let f = 0; f < foreignKeysList.value.length; f++) {
        const fk = foreignKeysList.value[f];
        // Pre-validation paths keep the index (failures only). The stable,
        // content-based citation used for evidence and provenance is built
        // from VALIDATED values after the reads, so hostile getters on the
        // raw foreign-key object are never touched and the successful
        // output never records the array index.
        const fkPath = `${tablePath}.foreign_keys[${f}]`;
        const fkRefused = refusePollutingOwnKeys(fk, fkPath, isProxy);
        if (!fkRefused.success) return fkRefused;

        const fromColumnRaw = readRequiredField(
          fk,
          "from_column",
          `${fkPath}.from_column`,
          isProxy,
        );
        if (!fromColumnRaw.success) return fromColumnRaw;
        const fromColumn = readIdentifier(
          fromColumnRaw.value,
          `${fkPath}.from_column`,
          isProxy,
        );
        if (!fromColumn.success) return fromColumn;

        const toTableRaw = readRequiredField(
          fk,
          "to_table",
          `${fkPath}.to_table`,
          isProxy,
        );
        if (!toTableRaw.success) return toTableRaw;
        const toTable = readIdentifier(
          toTableRaw.value,
          `${fkPath}.to_table`,
          isProxy,
        );
        if (!toTable.success) return toTable;

        const toColumnRaw = readRequiredField(
          fk,
          "to_column",
          `${fkPath}.to_column`,
          isProxy,
        );
        if (!toColumnRaw.success) return toColumnRaw;
        const toColumn = readIdentifier(
          toColumnRaw.value,
          `${fkPath}.to_column`,
          isProxy,
        );
        if (!toColumn.success) return toColumn;

        fks.push({
          from_column: fromColumn.value,
          to_table: toTable.value,
          to_column: toColumn.value,
        });
      }
      foreign_keys = fks;
    }

    // Budget wall after key processing.
    const afterKeys = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!afterKeys.success) return afterKeys;

    const decoded: SchemaTable = {
      name: name.value,
      columns,
      ...(primary_key !== undefined ? { primary_key } : {}),
      ...(foreign_keys !== undefined ? { foreign_keys } : {}),
    };
    tables.push(decoded);
  }

  // Budget wall before reporting success.
  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!finalBudget.success) return finalBudget;

  return ok(
    markValidated({ source: source.value, tables } satisfies SchemaSnapshot),
  );
}

// ---------------------------------------------------------------------------
// proposeLinks
// ---------------------------------------------------------------------------

/** Lowercase snake_case form of an ontology entity name. */
function toSnakeCase(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    const prev = i > 0 ? name[i - 1] : "";
    if (
      ch >= "A" &&
      ch <= "Z" &&
      i > 0 &&
      ((prev >= "a" && prev <= "z") || (prev >= "0" && prev <= "9"))
    ) {
      out += "_";
    }
    out += ch.toLowerCase();
  }
  return out;
}

function compareEvidence(
  a: LinkProposalEvidence,
  b: LinkProposalEvidence,
): number {
  return (
    compareCodePoint(a.kind, b.kind) ||
    compareCodePoint(a.from_column, b.from_column) ||
    compareCodePoint(a.to_column, b.to_column) ||
    compareCodePoint(a.detail, b.detail)
  );
}

/** Unique case-insensitive entity index: lowercase name → entity (or `null`). */
function buildEntityIndex(
  entities: readonly OntologyEntity[],
): Map<string, OntologyEntity | null> {
  const index = new Map<string, OntologyEntity | null>();
  for (const entity of entities) {
    const key = entity.name.toLowerCase();
    index.set(key, index.has(key) ? null : entity);
  }
  return index;
}

/**
 * Match a snapshot table to an ontology entity: exact `name` first, then a
 * case-insensitive match when it is unique. Returns `null` when unmatched.
 */
function matchEntity(
  tableName: string,
  entitiesByName: Map<string, OntologyEntity>,
  entityIndex: Map<string, OntologyEntity | null>,
): OntologyEntity | null {
  const exact = entitiesByName.get(tableName);
  if (exact !== undefined) return exact;
  const folded = entityIndex.get(tableName.toLowerCase());
  return folded === undefined ? null : folded;
}

/**
 * Deterministically propose entity-to-entity LINKS from a validated snapshot
 * using `declared_key` and `name_match` evidence only. Proposals are
 * deduplicated by `(from, to, join.from_field, join.to_field)`, evidence is
 * merged (bounded by `MAX_EVIDENCE_PER_PROPOSAL`, deterministically sorted),
 * the run is capped at `MAX_PROPOSALS`, and the result is sorted by
 * `(provenance.source, from, to, join.from_field, join.to_field)`.
 */
export function proposeLinks(
  ontology: Validated<OntologyDocument>,
  snapshot: Validated<SchemaSnapshot>,
  options?: ProposeLinksOptions,
): Result<readonly LinkProposal[]> {
  try {
    const docResult = unwrapValidated(ontology, "proposeLinks.ontology");
    if (!docResult.success) return docResult;
    const snapResult = unwrapValidated(snapshot, "proposeLinks.snapshot");
    if (!snapResult.success) return snapResult;
    return proposeLinksInner(docResult.value, snapResult.value, options);
  } catch (cause) {
    // Every check on the caught value must be guarded: `instanceof` reads the
    // prototype chain, so a Proxy whose `getPrototypeOf` trap throws would make
    // this handler throw. The check runs inside the same guarded region as the
    // formatting, which falls back to the typed HOSTILE_INPUT error.
    try {
      if (cause instanceof OntologyCodecError) return err(cause);
      const message = cause instanceof Error ? cause.message : undefined;
      // The message is echoed through `safeEcho` (bounded, control-stripped)
      // and a non-`Error` thrown value never reaches `String(cause)`.
      const detail =
        typeof message === "string"
          ? safeEcho(message)
          : "an unreadable thrown value";
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "proposeLinks",
          `link proposal refused: ${detail}`,
        ),
      );
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "proposeLinks",
          "link proposal refused: an unreadable thrown value",
        ),
      );
    }
  }
}

/**
 * Registry-checked unwrap of a `Validated` wrapper: `isValidated` refuses
 * forged look-alikes BEFORE the `value` descriptor is touched, so a hostile
 * `value` getter is never invoked. A missing own descriptor, an accessor, or
 * a throwing reflection target is refused with HOSTILE_INPUT.
 */
function unwrapValidated<T>(wrapper: Validated<T>, path: string): Result<T> {
  if (!isValidated(wrapper)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `the validated wrapper at ${path} is not registered`,
      ),
    );
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(wrapper, "value");
  } catch (cause) {
    // The caught value is untrusted: `instanceof` and `cause.message` are both
    // guarded, the message is echoed through `safeEcho` (bounded and
    // control-stripped), and a non-`Error` value never reaches `String(cause)`.
    let detail: string;
    try {
      const message = cause instanceof Error ? cause.message : undefined;
      detail =
        typeof message === "string"
          ? safeEcho(message)
          : "an unreadable thrown value";
    } catch {
      detail = "an unreadable thrown value";
    }
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while unwrapping ${path}: ${detail}`,
      ),
    );
  }
  if (!desc || "get" in desc || "set" in desc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `the "value" field of ${path} is missing or an accessor (getters are never invoked)`,
      ),
    );
  }
  return ok(desc.value as T);
}

function proposeLinksInner(
  doc: OntologyDocument,
  snap: SchemaSnapshot,
  options?: ProposeLinksOptions,
): Result<readonly LinkProposal[]> {
  const validatedOptions = validateOptions(
    options,
    "proposeLinks.options",
    false,
  );
  if (!validatedOptions.success) return validatedOptions;
  const nowFn = validatedOptions.value.now ?? Date.now;
  const clockResult = buildClock(nowFn);
  if (!clockResult.success) return clockResult;
  const clock = clockResult.value;

  const entitiesByName = new Map<string, OntologyEntity>();
  for (const entity of doc.entities) entitiesByName.set(entity.name, entity);
  const entityIndex = buildEntityIndex(doc.entities);

  // Snapshot table name → matched entity.
  const tableEntity = new Map<string, OntologyEntity>();
  for (const table of snap.tables) {
    const entity = matchEntity(table.name, entitiesByName, entityIndex);
    if (entity !== null) tableEntity.set(table.name, entity);
  }

  // Snapshot table name → declared primary-key names.
  const tablePrimaryKey = new Map<string, readonly string[]>();
  for (const table of snap.tables) {
    if (table.primary_key !== undefined) {
      tablePrimaryKey.set(table.name, table.primary_key);
    }
  }

  interface Mutable {
    readonly from: string;
    readonly to: string;
    readonly join: LinkProposalJoin;
    provenance: LinkProposalProvenance;
    readonly evidence: LinkProposalEvidence[];
  }
  const merged = new Map<string, Mutable>();

  const addProposal = (
    from: string,
    to: string,
    join: LinkProposalJoin,
    provenance: LinkProposalProvenance,
    evidence: LinkProposalEvidence,
  ): Result<null> => {
    const key = `${from}\u0000${to}\u0000${join.from_field}\u0000${join.to_field}`;
    const existing = merged.get(key);
    if (existing !== undefined) {
      existing.evidence.push(evidence);
      // Keep the provenance that sorts first by code point so a merged
      // proposal does not depend on the order the evidence was encountered.
      const provenanceOrder =
        compareCodePoint(provenance.source, existing.provenance.source) ||
        compareCodePoint(provenance.path, existing.provenance.path);
      if (provenanceOrder < 0) existing.provenance = provenance;
      return ok(null);
    }
    if (merged.size >= MAX_PROPOSALS) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "MAX_PROPOSALS",
          `proposal count exceeds MAX_PROPOSALS (${MAX_PROPOSALS}) at ${provenance.path}`,
        ),
      );
    }
    merged.set(key, { from, to, join, provenance, evidence: [evidence] });
    return ok(null);
  };

  // Evidence 1: declared_key — a snapshot foreign key connecting two
  // ontology-mapped entities.
  for (const table of snap.tables) {
    const fromEntity = tableEntity.get(table.name);
    if (fromEntity === undefined || table.foreign_keys === undefined) continue;
    for (let f = 0; f < table.foreign_keys.length; f++) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
      const fk = table.foreign_keys[f];
      const toEntity = matchEntity(fk.to_table, entitiesByName, entityIndex);
      if (toEntity === null) continue;
      // Stable, content-based citation: the array index is deliberately
      // omitted so evidence details and provenance do not depend on the
      // input order of the foreign-key list.
      const fkCitation =
        `tables.${safeEcho(table.name)}.foreign_keys.` +
        `${safeEcho(fk.from_column)}.to.` +
        `${safeEcho(fk.to_table)}.${safeEcho(fk.to_column)}`;
      const refused = addProposal(
        fromEntity.name,
        toEntity.name,
        { from_field: fk.from_column, to_field: fk.to_column },
        {
          source: snap.source,
          path: fkCitation,
        },
        {
          kind: "declared_key",
          from_column: fk.from_column,
          to_column: fk.to_column,
          detail: fkCitation,
        },
      );
      if (!refused.success) return refused;
    }
  }

  // Evidence 2: name_match — a column on entity A named `<entityB_snake>_id`
  // or matching a primary_key / identity_keys field on entity B.
  for (const tableA of snap.tables) {
    const fromEntity = tableEntity.get(tableA.name);
    if (fromEntity === undefined) continue;
    for (const column of tableA.columns) {
      for (const tableB of snap.tables) {
        const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
        if (!budget.success) return budget;
        if (tableB.name === tableA.name) continue;
        const toEntity = tableEntity.get(tableB.name);
        if (toEntity === undefined) continue;
        const snakeB = toSnakeCase(toEntity.name);
        const keysB = new Set<string>([
          ...(toEntity.identity_keys ?? []),
          ...(tablePrimaryKey.get(tableB.name) ?? []),
        ]);
        let toField: string | null = null;
        if (column.name === `${snakeB}_id`) {
          // A bare `<entity>_id` column proposes a link only when the target
          // declares exactly ONE identity-key field (table primary_key
          // first, then the entity's identity_keys). Of the two deterministic
          // options for composite keys — pick the first field by code point,
          // or propose only when the key has exactly one field — we choose
          // the LATTER: composite keys are ambiguous for a singular `_id`
          // column, and there is deliberately no fallback to a guessed
          // "id" column.
          // An omitted `identity_keys` property is treated as empty (same
          // as the `keysB` assembly above), so a target with neither a
          // table primary key nor identity keys never anchors a proposal.
          const declared =
            tablePrimaryKey.get(tableB.name) ?? toEntity.identity_keys ?? [];
          if (declared.length === 1) toField = declared[0];
        } else if (keysB.has(column.name)) {
          toField = column.name;
        }
        if (toField === null) continue;
        // Skip when the ontology already declares this exact link.
        const alreadyLinked = doc.links.some(
          (link) =>
            link.from === fromEntity.name &&
            link.to === toEntity.name &&
            link.join.from_field === column.name &&
            link.join.to_field === toField,
        );
        if (alreadyLinked) continue;
        const refused = addProposal(
          fromEntity.name,
          toEntity.name,
          { from_field: column.name, to_field: toField },
          {
            source: snap.source,
            path: `tables.${safeEcho(tableA.name)}.columns.${safeEcho(column.name)}`,
          },
          {
            kind: "name_match",
            from_column: column.name,
            to_column: toField,
            detail: `tables.${safeEcho(tableA.name)}.columns.${safeEcho(column.name)}`,
          },
        );
        if (!refused.success) return refused;
      }
    }
  }

  // Freeze, sort evidence, cap evidence, compute scores and statuses.
  const proposals: LinkProposal[] = [];
  for (const entry of merged.values()) {
    const evidence = [...entry.evidence]
      .sort(compareEvidence)
      .slice(0, MAX_EVIDENCE_PER_PROPOSAL);
    const score = evidence.some((e) => e.kind === "declared_key") ? 1.0 : 0.75;
    proposals.push({
      from: entry.from,
      to: entry.to,
      join: entry.join,
      evidence,
      score,
      status: "pending",
      provenance: entry.provenance,
    });
  }
  proposals.sort(
    (a, b) =>
      compareCodePoint(a.provenance.source, b.provenance.source) ||
      compareCodePoint(a.from, b.from) ||
      compareCodePoint(a.to, b.to) ||
      compareCodePoint(a.join.from_field, b.join.from_field) ||
      compareCodePoint(a.join.to_field, b.join.to_field),
  );
  return ok(proposals);
}

// ---------------------------------------------------------------------------
// serializeLinkProposalReview
// ---------------------------------------------------------------------------

/**
 * Serialise proposals into the deterministic, code-point-sorted review JSON
 * (OD3) at `.architecture/ontology.discovery-review.json`. The output never
 * contains sample values and never mutates `.architecture/ontology.yaml`.
 */
export function serializeLinkProposalReview(
  proposals: readonly LinkProposal[],
): Result<string> {
  const document: LinkProposalReviewDocument = {
    schema_version: "1.0",
    target: LINK_PROPOSAL_REVIEW_TARGET,
    data_only_notice: DISCOVERY_DATA_ONLY_NOTICE,
    proposals,
  };
  return ok(serializeBriefJson(document));
}
