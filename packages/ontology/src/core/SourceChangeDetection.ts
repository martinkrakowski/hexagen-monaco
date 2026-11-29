// packages/ontology/src/core/SourceChangeDetection.ts
//
// HXO16: pure, environment-agnostic source change detection. Diffs two
// validated `SchemaSnapshot` values and reports the affected ontology
// entities, links, and kinetic actions. ZERO `node:*`, filesystem, or
// network imports — this file is safe for browser / Next.js bundles.
//
// Hostile-input contract: every failure is a typed `Result` refusal; nothing
// ever throws, and an unknown state is NEVER reported as "unchanged". Sample
// values never appear in any diff output or error message — details are
// structural paths only, echoed through `safeEcho`.

import {
  err,
  ok,
  OntologyCodecError,
  validatedBrand,
  type IsProxyDetector,
  type OntologyDocument,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_NODES,
  normalizeOntologyAst,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  MAX_COLUMNS_PER_TABLE,
  MAX_DISCOVERY_TABLES,
  validateOptions,
  type DecodeClock,
  type SchemaSnapshot,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Hard cap on changes reported by one `detectSourceChanges` run. */
export const MAX_SOURCE_CHANGES = 256;

/** Hard wall-clock budget for one diff (milliseconds). */
export const MAX_SOURCE_DIFF_BUDGET_MS = 2_000;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type SourceChangeKind =
  | "table_added"
  | "table_removed"
  | "column_added"
  | "column_removed"
  | "column_type_changed"
  | "primary_key_changed"
  | "foreign_key_added"
  | "foreign_key_removed";

export interface SourceSchemaChange {
  readonly kind: SourceChangeKind;
  readonly table: string;
  readonly column?: string;
  readonly before_type?: string;
  readonly after_type?: string;
  readonly detail: string;
}

export type ProvenanceMatchKind = "structured_provenance" | "provenance_string";

export interface AffectedOntologyEntity {
  readonly name: string;
  readonly match_kind: ProvenanceMatchKind;
  readonly provenance_refs: readonly string[];
  readonly change_kinds: readonly SourceChangeKind[];
}

export interface AffectedOntologyLink {
  readonly name: string;
  readonly via_entity: string;
}

export interface AffectedOntologyAction {
  readonly name: string;
  readonly via_entity: string;
}

export interface SourceChangeReport {
  readonly schema_version: "1.0";
  readonly status: "unchanged" | "changed";
  readonly before_source: string;
  readonly after_source: string;
  readonly changes: readonly SourceSchemaChange[];
  readonly affected_entities: readonly AffectedOntologyEntity[];
  readonly affected_links: readonly AffectedOntologyLink[];
  readonly affected_kinetic_actions: readonly AffectedOntologyAction[];
}

export interface SourceChangeDetectionOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED at runtime. */
  readonly isProxy: IsProxyDetector;
  /** Injected monotone clock for the diff budget (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface SerializeSourceChangeReportOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED at runtime. */
  readonly isProxy: IsProxyDetector;
}

// ---------------------------------------------------------------------------
// Local helpers
// ---------------------------------------------------------------------------

const DIFF_ENTRY = "detectSourceChanges";

/** A defensively-copied, shape-checked snapshot table. */
interface SafeForeignKey {
  readonly from_column: string;
  readonly to_table: string;
  readonly to_column: string;
}

/** A defensively-copied, shape-checked snapshot table. */
interface SafeTable {
  readonly name: string;
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly primary_key?: readonly string[];
  readonly foreign_keys?: readonly SafeForeignKey[];
}

/** A defensively-copied, shape-checked snapshot. */
interface SafeSnapshot {
  readonly source: string;
  readonly tables: readonly SafeTable[];
}

interface CopyBudget {
  nodes: number;
}

/**
 * Read ONE array element through its own descriptor: a sparse index is a
 * MALFORMED_ONTOLOGY refusal and an accessor is a HOSTILE_INPUT refusal.
 */
function readArrayElement(
  arr: readonly unknown[],
  index: number,
  path: string,
): Result<unknown> {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(arr, String(index));
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading index ${index} of ${path}`,
      ),
    );
  }
  if (!desc) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `array at ${path} is sparse (missing index ${index})`,
      ),
    );
  }
  if ("get" in desc || "set" in desc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `element at ${path} is an accessor (getters are never invoked)`,
      ),
    );
  }
  return ok(desc.value);
}

/**
 * Validate a `Validated<T>` wrapper at the trust boundary: a non-null plain
 * object gated by the injected `isProxy` detector, carrying the
 * `validatedBrand` own property equal to `"OntologyAst"`, whose `.value` is a
 * non-null plain object gated by `isProxy`. Returns the wrapper's `.value` as
 * a plain record with polluting keys already refused.
 */
function validateWrapper(
  wrapper: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<Readonly<Record<string, unknown>>> {
  if (
    wrapper === null ||
    typeof wrapper !== "object" ||
    Array.isArray(wrapper)
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated wrapper object at ${path}, got ${
          wrapper === null
            ? "null"
            : Array.isArray(wrapper)
              ? "an array"
              : typeof wrapper
        }`,
      ),
    );
  }
  const gate = proxyGate(wrapper, path, isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(wrapper, 8, path, isProxy);
  if (!plain.success) return plain;
  let brandDesc: PropertyDescriptor | undefined;
  try {
    brandDesc = Object.getOwnPropertyDescriptor(wrapper, validatedBrand);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        "reflection threw while reading the validated brand",
      ),
    );
  }
  if (!brandDesc || "get" in brandDesc || "set" in brandDesc) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `${path} is missing the validated brand (or it is an accessor)`,
      ),
    );
  }
  if (brandDesc.value !== "OntologyAst") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `${path} carries an invalid validated brand`,
      ),
    );
  }
  const value = readOwnDataProperty(wrapper, "value", path, isProxy);
  if (!value.success) return value;
  const valuePlain = readPlainObject(value.value, 8, path, isProxy);
  if (!valuePlain.success) return valuePlain;
  return ok(valuePlain.value.record);
}

/**
 * Validate and defensively copy a snapshot's shape through own descriptors
 * only: `source`, `tables` (dense, within `MAX_DISCOVERY_TABLES`), and the
 * per-table `columns` / `primary_key` / `foreign_keys` arrays (within
 * `MAX_COLUMNS_PER_TABLE`). The wall-clock budget is checked on each table.
 */
function validateSnapshot(
  wrapper: Validated<SchemaSnapshot>,
  path: string,
  isProxy: IsProxyDetector,
  clock: DecodeClock,
): Result<SafeSnapshot> {
  const value = validateWrapper(wrapper, path, isProxy);
  if (!value.success) return value;

  const sourceRaw = readOwnDataProperty(
    value.value,
    "source",
    `${path}.source`,
    isProxy,
  );
  if (!sourceRaw.success) return sourceRaw;
  const source = readBoundedString(sourceRaw.value, `${path}.source`, isProxy);
  if (!source.success) return source;

  const tablesRaw = readOwnDataProperty(
    value.value,
    "tables",
    `${path}.tables`,
    isProxy,
  );
  if (!tablesRaw.success) return tablesRaw;
  const tables = readDenseArray(
    tablesRaw.value,
    MAX_DISCOVERY_TABLES,
    `${path}.tables`,
    isProxy,
  );
  if (!tables.success) return tables;

  const safeTables: SafeTable[] = [];
  for (let i = 0; i < tables.value.length; i++) {
    const budget = checkBudget(clock, MAX_SOURCE_DIFF_BUDGET_MS, DIFF_ENTRY);
    if (!budget.success) return budget;
    const tablePath = `${path}.tables[${i}]`;
    const tablePlain = readPlainObject(tables.value[i], 16, tablePath, isProxy);
    if (!tablePlain.success) return tablePlain;

    const nameRaw = readOwnDataProperty(
      tables.value[i],
      "name",
      `${tablePath}.name`,
      isProxy,
    );
    if (!nameRaw.success) return nameRaw;
    const name = readBoundedString(nameRaw.value, `${tablePath}.name`, isProxy);
    if (!name.success) return name;

    const columnsRaw = readOwnDataProperty(
      tables.value[i],
      "columns",
      `${tablePath}.columns`,
      isProxy,
    );
    if (!columnsRaw.success) return columnsRaw;
    const columns = readDenseArray(
      columnsRaw.value,
      MAX_COLUMNS_PER_TABLE,
      `${tablePath}.columns`,
      isProxy,
    );
    if (!columns.success) return columns;
    const safeColumns: { readonly name: string; readonly type: string }[] = [];
    for (let j = 0; j < columns.value.length; j++) {
      const colPath = `${tablePath}.columns[${j}]`;
      const colPlain = readPlainObject(columns.value[j], 8, colPath, isProxy);
      if (!colPlain.success) return colPlain;
      const colNameRaw = readOwnDataProperty(
        columns.value[j],
        "name",
        `${colPath}.name`,
        isProxy,
      );
      if (!colNameRaw.success) return colNameRaw;
      const colName = readBoundedString(
        colNameRaw.value,
        `${colPath}.name`,
        isProxy,
      );
      if (!colName.success) return colName;
      const colTypeRaw = readOwnDataProperty(
        columns.value[j],
        "type",
        `${colPath}.type`,
        isProxy,
      );
      if (!colTypeRaw.success) return colTypeRaw;
      const colType = readBoundedString(
        colTypeRaw.value,
        `${colPath}.type`,
        isProxy,
      );
      if (!colType.success) return colType;
      safeColumns.push({ name: colName.value, type: colType.value });
    }

    const pkRaw = readOwnDataProperty(
      tables.value[i],
      "primary_key",
      `${tablePath}.primary_key`,
      isProxy,
    );
    if (!pkRaw.success) return pkRaw;
    let primary_key: readonly string[] | undefined;
    if (pkRaw.value !== undefined) {
      const pk = readDenseArray(
        pkRaw.value,
        MAX_COLUMNS_PER_TABLE,
        `${tablePath}.primary_key`,
        isProxy,
      );
      if (!pk.success) return pk;
      const keys: string[] = [];
      for (let j = 0; j < pk.value.length; j++) {
        const key = readBoundedString(
          pk.value[j],
          `${tablePath}.primary_key[${j}]`,
          isProxy,
        );
        if (!key.success) return key;
        keys.push(key.value);
      }
      primary_key = keys;
    }

    const fkRaw = readOwnDataProperty(
      tables.value[i],
      "foreign_keys",
      `${tablePath}.foreign_keys`,
      isProxy,
    );
    if (!fkRaw.success) return fkRaw;
    let foreign_keys: SafeTable["foreign_keys"] | undefined;
    if (fkRaw.value !== undefined) {
      const fks = readDenseArray(
        fkRaw.value,
        MAX_COLUMNS_PER_TABLE,
        `${tablePath}.foreign_keys`,
        isProxy,
      );
      if (!fks.success) return fks;
      const safeFks: SafeForeignKey[] = [];
      for (let j = 0; j < fks.value.length; j++) {
        const fkPath = `${tablePath}.foreign_keys[${j}]`;
        const fkPlain = readPlainObject(fks.value[j], 8, fkPath, isProxy);
        if (!fkPlain.success) return fkPlain;
        const fromRaw = readOwnDataProperty(
          fks.value[j],
          "from_column",
          `${fkPath}.from_column`,
          isProxy,
        );
        if (!fromRaw.success) return fromRaw;
        const from = readBoundedString(
          fromRaw.value,
          `${fkPath}.from_column`,
          isProxy,
        );
        if (!from.success) return from;
        const toTableRaw = readOwnDataProperty(
          fks.value[j],
          "to_table",
          `${fkPath}.to_table`,
          isProxy,
        );
        if (!toTableRaw.success) return toTableRaw;
        const toTable = readBoundedString(
          toTableRaw.value,
          `${fkPath}.to_table`,
          isProxy,
        );
        if (!toTable.success) return toTable;
        const toColRaw = readOwnDataProperty(
          fks.value[j],
          "to_column",
          `${fkPath}.to_column`,
          isProxy,
        );
        if (!toColRaw.success) return toColRaw;
        const toCol = readBoundedString(
          toColRaw.value,
          `${fkPath}.to_column`,
          isProxy,
        );
        if (!toCol.success) return toCol;
        safeFks.push({
          from_column: from.value,
          to_table: toTable.value,
          to_column: toCol.value,
        });
      }
      foreign_keys = safeFks;
    }

    safeTables.push({
      name: name.value,
      columns: safeColumns,
      ...(primary_key !== undefined ? { primary_key } : {}),
      ...(foreign_keys !== undefined ? { foreign_keys } : {}),
    });
  }
  return ok({ source: source.value, tables: safeTables });
}

const fkKey = (fk: {
  readonly from_column: string;
  readonly to_table: string;
  readonly to_column: string;
}): string => `${fk.from_column}->${fk.to_table}.${fk.to_column}`;

const sameStringArray = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Diff two defensively-copied snapshots across tables, columns (with `type`),
 * `primary_key`, and `foreign_keys`, capped at `MAX_SOURCE_CHANGES` and
 * sorted by `(kind, table, column ?? "", detail)` with `compareCodePoint`.
 */
function diffSnapshots(
  before: SafeSnapshot,
  after: SafeSnapshot,
  clock: DecodeClock,
): Result<SourceSchemaChange[]> {
  const changes: SourceSchemaChange[] = [];
  const push = (change: SourceSchemaChange): Result<null> => {
    if (changes.length >= MAX_SOURCE_CHANGES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${DIFF_ENTRY}.changes`,
          `diff exceeds MAX_SOURCE_CHANGES (${MAX_SOURCE_CHANGES})`,
        ),
      );
    }
    changes.push(change);
    return ok(null);
  };

  const beforeByName = new Map<string, SafeTable>();
  for (const table of before.tables) beforeByName.set(table.name, table);
  const seenAfter = new Set<string>();

  for (const afterTable of after.tables) {
    const budget = checkBudget(clock, MAX_SOURCE_DIFF_BUDGET_MS, DIFF_ENTRY);
    if (!budget.success) return budget;
    const beforeTable = beforeByName.get(afterTable.name);
    if (beforeTable === undefined) {
      const refused = push({
        kind: "table_added",
        table: afterTable.name,
        detail: `tables.${safeEcho(afterTable.name)}`,
      });
      if (!refused.success) return refused;
      continue;
    }
    seenAfter.add(afterTable.name);

    // Columns (with type).
    const beforeCols = new Map<string, string>();
    for (const col of beforeTable.columns) beforeCols.set(col.name, col.type);
    const afterCols = new Map<string, string>();
    for (const col of afterTable.columns) afterCols.set(col.name, col.type);
    for (const [columnName, afterType] of afterCols) {
      const beforeType = beforeCols.get(columnName);
      if (beforeType === undefined) {
        const refused = push({
          kind: "column_added",
          table: afterTable.name,
          column: columnName,
          detail: `tables.${safeEcho(afterTable.name)}.columns.${safeEcho(columnName)}`,
        });
        if (!refused.success) return refused;
      } else if (beforeType !== afterType) {
        const refused = push({
          kind: "column_type_changed",
          table: afterTable.name,
          column: columnName,
          before_type: beforeType,
          after_type: afterType,
          detail: `tables.${safeEcho(afterTable.name)}.columns.${safeEcho(columnName)}`,
        });
        if (!refused.success) return refused;
      }
    }
    for (const [columnName, beforeType] of beforeCols) {
      if (!afterCols.has(columnName)) {
        const refused = push({
          kind: "column_removed",
          table: afterTable.name,
          column: columnName,
          before_type: beforeType,
          detail: `tables.${safeEcho(afterTable.name)}.columns.${safeEcho(columnName)}`,
        });
        if (!refused.success) return refused;
      }
    }

    // Primary key.
    const pkBefore = beforeTable.primary_key ?? [];
    const pkAfter = afterTable.primary_key ?? [];
    if (!sameStringArray(pkBefore, pkAfter)) {
      const refused = push({
        kind: "primary_key_changed",
        table: afterTable.name,
        detail: `tables.${safeEcho(afterTable.name)}.primary_key`,
      });
      if (!refused.success) return refused;
    }

    // Foreign keys.
    const beforeFks = new Map<string, SafeForeignKey>();
    for (const fk of beforeTable.foreign_keys ?? []) {
      if (!beforeFks.has(fkKey(fk))) beforeFks.set(fkKey(fk), fk);
    }
    const afterFks = new Map<string, SafeForeignKey>();
    for (const fk of afterTable.foreign_keys ?? []) {
      if (!afterFks.has(fkKey(fk))) afterFks.set(fkKey(fk), fk);
    }
    for (const [key, fk] of afterFks) {
      if (!beforeFks.has(key)) {
        const refused = push({
          kind: "foreign_key_added",
          table: afterTable.name,
          column: fk.from_column,
          detail: `tables.${safeEcho(afterTable.name)}.foreign_keys.${safeEcho(key)}`,
        });
        if (!refused.success) return refused;
      }
    }
    for (const [key, fk] of beforeFks) {
      if (!afterFks.has(key)) {
        const refused = push({
          kind: "foreign_key_removed",
          table: afterTable.name,
          column: fk.from_column,
          detail: `tables.${safeEcho(afterTable.name)}.foreign_keys.${safeEcho(key)}`,
        });
        if (!refused.success) return refused;
      }
    }
  }
  for (const beforeTable of before.tables) {
    if (!seenAfter.has(beforeTable.name)) {
      const refused = push({
        kind: "table_removed",
        table: beforeTable.name,
        detail: `tables.${safeEcho(beforeTable.name)}`,
      });
      if (!refused.success) return refused;
    }
  }

  changes.sort(
    (a, b) =>
      compareCodePoint(a.kind, b.kind) ||
      compareCodePoint(a.table, b.table) ||
      compareCodePoint(a.column ?? "", b.column ?? "") ||
      compareCodePoint(a.detail, b.detail),
  );
  return ok(changes);
}

const provenanceStringMatches = (
  provenance: readonly string[],
  tableName: string,
  beforeSource: string,
  afterSource: string,
): string[] => {
  const matches: string[] = [];
  for (const ref of provenance) {
    if (
      ref === tableName ||
      ref === `${beforeSource}:${tableName}` ||
      ref === `${beforeSource}.${tableName}` ||
      ref === `${afterSource}:${tableName}` ||
      ref === `${afterSource}.${tableName}`
    ) {
      if (!matches.includes(ref)) matches.push(ref);
    }
  }
  return matches;
};

/**
 * Match changed tables to ontology entities: primary via
 * `structured_provenance` (`connector`, `table`, `key_column`), fallback via
 * the `provenance` string list. Deduplicated and sorted by `compareCodePoint`.
 */
function matchAffectedEntities(
  doc: OntologyDocument,
  changes: readonly SourceSchemaChange[],
  beforeSource: string,
  afterSource: string,
): AffectedOntologyEntity[] {
  const changedTables = [...new Set(changes.map((c) => c.table))].sort(
    compareCodePoint,
  );
  const affected: AffectedOntologyEntity[] = [];
  for (const entity of doc.entities) {
    const refs: string[] = [];
    const kinds: SourceChangeKind[] = [];
    let structuredMatch = false;
    for (const tableName of changedTables) {
      const tableChanges = changes.filter((c) => c.table === tableName);
      const spRefs: string[] = [];
      for (const sp of entity.structured_provenance ?? []) {
        if (
          sp.table === tableName &&
          (sp.connector === beforeSource || sp.connector === afterSource)
        ) {
          spRefs.push(`${sp.connector}:${sp.table}:${sp.key_column}`);
        }
      }
      if (spRefs.length > 0) {
        structuredMatch = true;
        refs.push(...spRefs);
        kinds.push(...tableChanges.map((c) => c.kind));
        continue;
      }
      // Fallback: only when the entity had NO structured match for this table.
      const stringRefs = provenanceStringMatches(
        entity.provenance ?? [],
        tableName,
        beforeSource,
        afterSource,
      );
      if (stringRefs.length > 0) {
        refs.push(...stringRefs);
        kinds.push(...tableChanges.map((c) => c.kind));
      }
    }
    if (kinds.length > 0) {
      affected.push({
        name: entity.name,
        match_kind: structuredMatch
          ? "structured_provenance"
          : "provenance_string",
        provenance_refs: [...new Set(refs)].sort(compareCodePoint),
        change_kinds: [...new Set(kinds)].sort(compareCodePoint),
      });
    }
  }
  affected.sort((a, b) => compareCodePoint(a.name, b.name));
  return affected;
}

const dedupeByName = <T extends { readonly name: string }>(
  items: readonly T[],
): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item.name)) {
      seen.add(item.name);
      out.push(item);
    }
  }
  return out.sort((a, b) => compareCodePoint(a.name, b.name));
};

// ---------------------------------------------------------------------------
// detectSourceChanges
// ---------------------------------------------------------------------------

/**
 * Diff two validated `SchemaSnapshot` values and report the affected ontology
 * entities, links, and kinetic actions. Pure and environment-agnostic: the
 * Proxy detector and clock are injected, and every failure is a typed
 * `Result` refusal. The output contains structural metadata only — never
 * sample values.
 */
export function detectSourceChanges(
  ontology: Validated<OntologyDocument>,
  before: Validated<SchemaSnapshot>,
  after: Validated<SchemaSnapshot>,
  options: SourceChangeDetectionOptions,
): Result<SourceChangeReport> {
  const opts = validateOptions(options, "detectSourceChanges.options", true);
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;
  const nowFn = opts.value.now ?? Date.now;
  const clockResult = buildClock(nowFn);
  if (!clockResult.success) return clockResult;
  const clock = clockResult.value;

  // Gate the ontology wrapper (plain, non-Proxy, branded) BEFORE normalising.
  const ontologyShape = validateWrapper(ontology, "ontology", isProxy);
  if (!ontologyShape.success) return ontologyShape;

  let norm: Validated<OntologyDocument>;
  try {
    norm = normalizeOntologyAst(ontology);
  } catch (caught) {
    if (caught instanceof OntologyCodecError) return err(caught);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        "ontology normalisation refused the document",
      ),
    );
  }
  const doc: OntologyDocument = norm.value;
  const beforeSafe = validateSnapshot(before, "before", isProxy, clock);
  if (!beforeSafe.success) return beforeSafe;
  const afterSafe = validateSnapshot(after, "after", isProxy, clock);
  if (!afterSafe.success) return afterSafe;

  const changes = diffSnapshots(beforeSafe.value, afterSafe.value, clock);
  if (!changes.success) return changes;

  const affectedEntities = matchAffectedEntities(
    doc,
    changes.value,
    beforeSafe.value.source,
    afterSafe.value.source,
  );
  const affectedNames = new Set(affectedEntities.map((e) => e.name));

  const affectedLinks: AffectedOntologyLink[] = [];
  for (const link of doc.links) {
    const via = affectedNames.has(link.from)
      ? link.from
      : affectedNames.has(link.to)
        ? link.to
        : undefined;
    if (via !== undefined)
      affectedLinks.push({ name: link.name, via_entity: via });
  }
  const affectedActions: AffectedOntologyAction[] = [];
  for (const action of doc.kinetic_actions) {
    if (affectedNames.has(action.target)) {
      affectedActions.push({ name: action.name, via_entity: action.target });
    }
  }

  const report: SourceChangeReport = {
    schema_version: "1.0",
    status: changes.value.length === 0 ? "unchanged" : "changed",
    before_source: beforeSafe.value.source,
    after_source: afterSafe.value.source,
    changes: changes.value,
    affected_entities: affectedEntities,
    affected_links: dedupeByName(affectedLinks),
    affected_kinetic_actions: dedupeByName(affectedActions),
  };
  return ok(report);
}

// ---------------------------------------------------------------------------
// serializeSourceChangeReport
// ---------------------------------------------------------------------------

/**
 * Deep-copy a validated report through own descriptors only (getters are
 * NEVER invoked), bounded by `MAX_SERIALIZE_NODES`. Throwing reflection,
 * accessors, prototypes, and polluting keys are refused.
 */
function deepCopyReportValue(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector,
  budget: CopyBudget,
): Result<unknown> {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing non-serialisable value at ${path}`,
        ),
      );
    }
    return ok(value);
  }
  budget.nodes += 1;
  if (budget.nodes > MAX_SERIALIZE_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `report exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
      ),
    );
  }
  const gate = proxyGate(value, path, isProxy);
  if (gate) return err(gate);
  if (Array.isArray(value)) {
    if (value.length > MAX_SERIALIZE_NODES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `array at ${path} has ${value.length} items, exceeding MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES})`,
        ),
      );
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const element = readArrayElement(value, i, `${path}[${i}]`);
      if (!element.success) return element;
      const copied = deepCopyReportValue(
        element.value,
        `${path}[${i}]`,
        isProxy,
        budget,
      );
      if (!copied.success) return copied;
      out.push(copied.value);
    }
    return ok(out);
  }
  const plain = readPlainObject(value, MAX_OBJECT_FIELDS, path, isProxy);
  if (!plain.success) return plain;
  const out: Record<string, unknown> = {};
  for (const key of plain.value.keys) {
    const field = readOwnDataProperty(
      value,
      key,
      `${path}.${safeEcho(key)}`,
      isProxy,
    );
    if (!field.success) return field;
    const copied = deepCopyReportValue(
      field.value,
      `${path}.${safeEcho(key)}`,
      isProxy,
      budget,
    );
    if (!copied.success) return copied;
    out[key] = copied.value;
  }
  return ok(out);
}

const REPORT_REQUIRED_FIELDS: readonly string[] = [
  "schema_version",
  "status",
  "before_source",
  "after_source",
  "changes",
  "affected_entities",
  "affected_links",
  "affected_kinetic_actions",
];

/**
 * Serialise a source change report into the deterministic, code-point-sorted
 * brief JSON. The injected `isProxy` detector is REQUIRED. The report is
 * validated (non-null plain object, gated by `isProxy`, every required field
 * present through an own descriptor) and then deep-copied through own
 * descriptors — the caller's raw object (and any nested getter) is never
 * serialised directly.
 */
export function serializeSourceChangeReport(
  report: SourceChangeReport,
  options: SerializeSourceChangeReportOptions,
): Result<string> {
  const opts = validateOptions(
    options,
    "serializeSourceChangeReport.options",
    true,
  );
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;

  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "report",
        `expected a report object at report, got ${
          report === null
            ? "null"
            : Array.isArray(report)
              ? "an array"
              : typeof report
        }`,
      ),
    );
  }
  const gate = proxyGate(report, "report", isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(report, 16, "report", isProxy);
  if (!plain.success) return plain;
  for (const key of REPORT_REQUIRED_FIELDS) {
    const field = readOwnDataProperty(report, key, `report.${key}`, isProxy);
    if (!field.success) return field;
    if (field.value === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `report.${key}`,
          `missing required field "${key}" at report.${key}`,
        ),
      );
    }
  }
  const copy = deepCopyReportValue(report, "report", isProxy, { nodes: 0 });
  if (!copy.success) return copy;
  return ok(serializeBriefJson(copy.value));
}
