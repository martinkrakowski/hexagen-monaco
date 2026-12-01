// packages/ontology/src/core/SampleShapeCheck.ts
//
// HXO19: pure, environment-agnostic declarative shape derivation from a
// `Validated<OntologyDocument>` and shape checking of an already-decoded
// offline sample export. ZERO `node:*`, filesystem, model, or network imports
// — this file is portable to a browser, a worker, or a Node process (layer
// rule: core/ is pure). Sample values NEVER appear in output or error
// messages: reports and errors carry ontology element references and counts
// only.

import type {
  IsProxyDetector,
  OntologyCardinality,
  OntologyDocument,
  OntologyPropertyType,
  Result,
  Validated,
} from "./OntologyAst.js";
import { OntologyCodecError, err, isValidated, ok } from "./OntologyAst.js";
import {
  MAX_ENTITIES,
  MAX_FIELDS_PER_ENTITY,
  MAX_STRING_LENGTH,
  MAX_TOTAL_NODES,
  compareCodePoint,
  normalizeOntologyAst,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  readPlainObject,
} from "./OntologyCodec.js";
import {
  MAX_PARSE_BUDGET_MS,
  buildClock,
  checkBudget,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Bounds (OD4 & codec alignment)
// ---------------------------------------------------------------------------

/** Hard cap on record count per entity in the sample export. */
export const MAX_RECORDS_PER_FILE = 1_000;

/** Hard cap on aggregated violation entries in a `SampleShapeReport`. */
export const MAX_SHAPE_VIOLATIONS = 256;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeriveShapesOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
}

export interface CheckSampleShapesOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected clock for the parse budget; defaults to `Date.now`. */
  readonly now?: () => number;
  /** When true, `customFormatCheck` MUST also be provided. */
  readonly requireCustomFormatCheck?: boolean;
  /** Optional per-type extra validation port over already-checked values. */
  readonly customFormatCheck?: (type: string, value: unknown) => boolean;
}

export interface SerializeSampleShapeReportOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
}

/** Declarative shape of one ontology property. */
export interface PropertyShape {
  readonly type: OntologyPropertyType;
  /** For `"enum"` properties: the copied `enum_values` of the ontology AST. */
  readonly allowed_values?: readonly string[];
}

/** Declarative shape of one outgoing link of an entity. */
export interface LinkTargetShape {
  readonly name: string;
  readonly target_entity: string;
  readonly cardinality: OntologyCardinality;
  readonly from_field: string;
  readonly to_field: string;
}

/** Declarative shape of one ontology entity. */
export interface EntityShape {
  readonly entity: string;
  readonly required_properties: readonly string[];
  readonly properties: Readonly<Record<string, PropertyShape>>;
  readonly links: readonly LinkTargetShape[];
}

/** A frozen, declarative shape set derived from a validated ontology. */
export interface OntologyShapeSet {
  readonly schema_version: "1.0";
  readonly entities: readonly EntityShape[];
}

export type ShapeViolationKind =
  | "missing_required"
  | "invalid_type"
  | "disallowed_value"
  | "unresolved_link_target"
  | "cardinality_violation";

const SHAPE_VIOLATION_KINDS: readonly ShapeViolationKind[] = [
  "missing_required",
  "invalid_type",
  "disallowed_value",
  "unresolved_link_target",
  "cardinality_violation",
];

/** One aggregated violation: (kind, element) with an occurrence count. */
export interface ShapeViolationSummary {
  readonly kind: ShapeViolationKind;
  /** Ontology element reference ONLY — never a sample value. */
  readonly element: string;
  readonly count: number;
}

/** Per-entity check summary. */
export interface EntityShapeCheckSummary {
  readonly entity: string;
  readonly record_count: number;
  readonly valid_count: number;
  readonly violation_counts: Readonly<Record<ShapeViolationKind, number>>;
}

/** The aggregated result of checking a sample export against derived shapes. */
export interface SampleShapeReport {
  readonly schema_version: "1.0";
  readonly status: "valid" | "violations";
  readonly entity_summaries: readonly EntityShapeCheckSummary[];
  readonly violations: readonly ShapeViolationSummary[];
}

const REPORT_KEYS: readonly string[] = [
  "schema_version",
  "status",
  "entity_summaries",
  "violations",
];

const SUMMARY_KEYS: readonly string[] = [
  "entity",
  "record_count",
  "valid_count",
  "violation_counts",
];

const VIOLATION_KEYS: readonly string[] = ["kind", "element", "count"];

const VIOLATION_COUNT_KEYS: readonly string[] = [...SHAPE_VIOLATION_KINDS];

/** Standard UUID shape: 8-4-4-4-12 hex digits. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Joinable primitive values for link resolution. */
function isJoinable(value: unknown): boolean {
  const t = typeof value;
  return t === "string" || t === "number" || t === "boolean" || t === "bigint";
}

function violationsOverflow(): OntologyCodecError {
  return new OntologyCodecError(
    "BOUNDS_EXCEEDED",
    "violations",
    `aggregated violations exceed MAX_SHAPE_VIOLATIONS (${MAX_SHAPE_VIOLATIONS})`,
  );
}

// ---------------------------------------------------------------------------
// Strict options validation
// ---------------------------------------------------------------------------

interface StrictOptions {
  readonly isProxy: IsProxyDetector;
  readonly now: (() => number) | undefined;
  readonly requireCustomFormatCheck: boolean | undefined;
  readonly customFormatCheck:
    | ((type: string, value: unknown) => boolean)
    | undefined;
}

/**
 * Validate the `options` bag of every public entry point WITHOUT invoking any
 * accessor: null, undefined, non-objects, arrays, non-plain objects,
 * polluting keys, accessors, and Proxies are refused with `HOSTILE_INPUT` at
 * `options`. `isProxy` is obtained through a caught own-data-descriptor read
 * and MUST be a function; it then gates the options object itself before the
 * remaining option fields are read. All reflection and detector failures are
 * caught — no invalid options input may throw.
 */
function validateStrictOptions(options: unknown): Result<StrictOptions> {
  // `Array.isArray` throws for a revoked Proxy; the check itself must be
  // inside a catching boundary so the public entry point never throws.
  let isArray: boolean;
  try {
    isArray = Array.isArray(options);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "reflection threw while inspecting options (revoked or hostile Proxy)",
      ),
    );
  }
  if (options === null || typeof options !== "object" || isArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        `options must be a plain object with a function isProxy detector, got ${
          options === null ? "null" : isArray ? "an array" : typeof options
        }`,
      ),
    );
  }
  const bag = options as object;
  let isProxyDesc: PropertyDescriptor | undefined;
  try {
    isProxyDesc = Object.getOwnPropertyDescriptor(bag, "isProxy");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "reflection threw while reading isProxy on options (hostile Proxy trap)",
      ),
    );
  }
  if (!isProxyDesc || "get" in isProxyDesc || "set" in isProxyDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options.isProxy must be an own data property holding a function Proxy detector",
      ),
    );
  }
  const isProxy = isProxyDesc.value;
  if (typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options.isProxy must be a function Proxy detector",
      ),
    );
  }
  const gate = proxyGate(bag, "options", isProxy);
  if (gate) return err(gate);
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(bag);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "reflection threw while reading the prototype of options",
      ),
    );
  }
  if (proto !== Object.prototype && proto !== null) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options must be a plain object, not a non-plain object",
      ),
    );
  }
  for (const key of ["__proto__", "constructor", "prototype"]) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "options",
          `reflection threw while probing "${key}" on options (hostile Proxy trap)`,
        ),
      );
    }
    if (desc !== undefined) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "options",
          `refusing polluting own key "${key}" at options`,
        ),
      );
    }
  }
  let now: unknown;
  let requireCustomFormatCheck: unknown;
  let customFormatCheck: unknown;
  for (const key of [
    "now",
    "requireCustomFormatCheck",
    "customFormatCheck",
  ] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "options",
          `reflection threw while reading "${key}" on options (hostile Proxy trap)`,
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
    else if (key === "requireCustomFormatCheck")
      requireCustomFormatCheck = desc.value;
    else customFormatCheck = desc.value;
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
  if (
    requireCustomFormatCheck !== undefined &&
    typeof requireCustomFormatCheck !== "boolean"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options.requireCustomFormatCheck must be a boolean when provided",
      ),
    );
  }
  if (
    customFormatCheck !== undefined &&
    typeof customFormatCheck !== "function"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "options",
        "options.customFormatCheck must be a function when provided",
      ),
    );
  }
  return ok({
    isProxy: isProxy as IsProxyDetector,
    now: now as (() => number) | undefined,
    requireCustomFormatCheck: requireCustomFormatCheck as boolean | undefined,
    customFormatCheck: customFormatCheck as
      | ((type: string, value: unknown) => boolean)
      | undefined,
  });
}

// ---------------------------------------------------------------------------
// Document validation and shape derivation
// ---------------------------------------------------------------------------

/**
 * Validate a `Validated<OntologyDocument>` wrapper at the trust boundary:
 * branded membership, Proxy gate, then a defensively normalised copy — all
 * inside a catching boundary, never throwing.
 */
function validateDocument(
  doc: Validated<OntologyDocument>,
  isProxy: IsProxyDetector,
): Result<OntologyDocument> {
  if (!isValidated(doc)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology",
        "expected a validated ontology document wrapper at ontology",
      ),
    );
  }
  const gate = proxyGate(doc, "ontology", isProxy);
  if (gate) return err(gate);
  let norm: Validated<OntologyDocument>;
  try {
    norm = normalizeOntologyAst(doc);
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
  return ok(norm.value);
}

/** Build the frozen declarative shape set from a normalised document. */
function buildShapeSet(doc: OntologyDocument): OntologyShapeSet {
  const entities: EntityShape[] = [...doc.entities]
    .sort((a, b) => compareCodePoint(a.name, b.name))
    .map((entity) => {
      const requiredProperties = Object.freeze(
        [...entity.identity_keys].sort(compareCodePoint),
      );
      const properties: Record<string, PropertyShape> = {};
      for (const key of Object.keys(entity.properties).sort(compareCodePoint)) {
        const prop = entity.properties[key];
        if (prop === undefined) continue;
        properties[key] = Object.freeze(
          prop.type === "enum"
            ? {
                type: "enum",
                allowed_values: Object.freeze([...(prop.enum_values ?? [])]),
              }
            : { type: prop.type },
        );
      }
      const links: LinkTargetShape[] = doc.links
        .filter((link) => link.from === entity.name)
        .sort((a, b) => compareCodePoint(a.name, b.name))
        .map((link) =>
          Object.freeze({
            name: link.name,
            target_entity: link.to,
            cardinality: link.cardinality,
            from_field: link.join.from_field,
            to_field: link.join.to_field,
          }),
        );
      return Object.freeze({
        entity: entity.name,
        required_properties: requiredProperties,
        properties: Object.freeze(properties),
        links: Object.freeze(links),
      });
    });
  return Object.freeze({
    schema_version: "1.0",
    entities: Object.freeze(entities),
  });
}

/**
 * Derive the pure, environment-agnostic declarative shape set from a
 * `Validated<OntologyDocument>`.
 */
export function deriveOntologyShapes(
  doc: Validated<OntologyDocument>,
  options: DeriveShapesOptions,
): Result<OntologyShapeSet> {
  const opts = validateStrictOptions(options);
  if (!opts.success) return opts;
  const docValid = validateDocument(doc, opts.value.isProxy);
  if (!docValid.success) return docValid;
  return ok(buildShapeSet(docValid.value));
}

// ---------------------------------------------------------------------------
// Sample decoding and shape checking
// ---------------------------------------------------------------------------

/** A decoded sample export: detached plain records per entity. */
interface SafeSample {
  readonly source: string;
  readonly records: ReadonlyMap<string, readonly Record<string, unknown>[]>;
}

/**
 * Decode the sample export through own-property descriptors and the proxy
 * gate ONLY (never direct property access on untrusted input). Bounds:
 * `MAX_ENTITIES` keys, `MAX_RECORDS_PER_FILE` records per entity,
 * `MAX_FIELDS_PER_ENTITY` own keys per record, `MAX_STRING_LENGTH` per
 * string property value. Sample values are never echoed.
 */
function decodeSample(
  sampleInput: unknown,
  knownEntities: ReadonlySet<string>,
  isProxy: IsProxyDetector,
  clock: DecodeClock,
): Result<SafeSample> {
  const root = readPlainObject(sampleInput, 8, "sample", isProxy);
  if (!root.success) return root;
  const sourceRaw = readOwnDataProperty(
    sampleInput,
    "source",
    "sample.source",
    isProxy,
  );
  if (!sourceRaw.success) return sourceRaw;
  const source = readBoundedString(sourceRaw.value, "sample.source", isProxy);
  if (!source.success) return source;
  const entitiesRaw = readOwnDataProperty(
    sampleInput,
    "entities",
    "sample.entities",
    isProxy,
  );
  if (!entitiesRaw.success) return entitiesRaw;
  const entities = readPlainObject(
    entitiesRaw.value,
    MAX_ENTITIES,
    "sample.entities",
    isProxy,
  );
  if (!entities.success) return entities;
  if (entities.value.keys.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "sample.entities",
        "sample.entities must contain at least one entity key",
      ),
    );
  }
  // An unknown sample entity key is never silently ignored — an unrecognized
  // portion of the sample must not become a successful report.
  for (const key of entities.value.keys) {
    if (!knownEntities.has(key)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "sample.entities",
          "sample.entities contains an entity key with no matching ontology entity",
        ),
      );
    }
  }
  const records = new Map<string, Record<string, unknown>[]>();
  for (const key of entities.value.keys) {
    const arrPath = `sample.entities.${key}`;
    const arr = readDenseArray(
      entities.value.record[key],
      MAX_RECORDS_PER_FILE,
      arrPath,
      isProxy,
    );
    if (!arr.success) return arr;
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const safeRecords: Record<string, unknown>[] = [];
    for (let i = 0; i < arr.value.length; i++) {
      const recPath = `${arrPath}[${i}]`;
      const recordBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!recordBudget.success) return recordBudget;
      const record = readPlainObject(
        arr.value[i],
        MAX_FIELDS_PER_ENTITY,
        recPath,
        isProxy,
      );
      if (!record.success) return record;
      for (const field of record.value.keys) {
        const value = record.value.record[field];
        if (typeof value === "string" && value.length > MAX_STRING_LENGTH) {
          return err(
            new OntologyCodecError(
              "BOUNDS_EXCEEDED",
              `${recPath}.${field}`,
              `string property value at ${recPath}.${field} exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
            ),
          );
        }
      }
      safeRecords.push(record.value.record);
    }
    records.set(key, safeRecords);
  }
  return ok({ source: source.value, records });
}

function emptyCounts(): Record<ShapeViolationKind, number> {
  return {
    missing_required: 0,
    invalid_type: 0,
    disallowed_value: 0,
    unresolved_link_target: 0,
    cardinality_violation: 0,
  };
}

/** Aggregated violation collector with the MAX_SHAPE_VIOLATIONS cap. */
class ViolationCollector {
  private readonly index = new Map<string, number>();
  readonly entries: ShapeViolationSummary[] = [];
  readonly perEntity = new Map<string, Record<ShapeViolationKind, number>>();

  countsFor(entity: string): Record<ShapeViolationKind, number> {
    const existing = this.perEntity.get(entity);
    if (existing !== undefined) return existing;
    const fresh = emptyCounts();
    this.perEntity.set(entity, fresh);
    return fresh;
  }

  /**
   * Returns false when the aggregated-entry cap has been exhausted. `count`
   * defaults to 1 (per-occurrence) and may carry an aggregated occurrence
   * count for link-level refusals.
   */
  add(
    entity: string,
    kind: ShapeViolationKind,
    element: string,
    count = 1,
  ): boolean {
    const key = `${kind}\u0000${element}`;
    const at = this.index.get(key);
    const counts = this.countsFor(entity);
    if (at !== undefined) {
      const entry = this.entries[at];
      if (entry !== undefined) {
        this.entries[at] = {
          kind,
          element,
          count: entry.count + count,
        };
      }
      counts[kind] += count;
      return true;
    }
    if (this.entries.length >= MAX_SHAPE_VIOLATIONS) return false;
    this.index.set(key, this.entries.length);
    this.entries.push({ kind, element, count });
    counts[kind] += count;
    return true;
  }

  sorted(): ShapeViolationSummary[] {
    return [...this.entries].sort((a, b) =>
      a.kind === b.kind
        ? compareCodePoint(a.element, b.element)
        : compareCodePoint(a.kind, b.kind),
    );
  }
}

/** Evaluate one record against one entity shape; returns true when valid. */
function checkRecord(
  shape: EntityShape,
  record: Readonly<Record<string, unknown>>,
  collector: ViolationCollector,
  customFormatCheck: ((type: string, value: unknown) => boolean) | undefined,
): Result<boolean> {
  let valid = true;
  for (const field of shape.required_properties) {
    const value = record[field];
    if (value === undefined || value === null) {
      if (
        !collector.add(
          shape.entity,
          "missing_required",
          `entities.${shape.entity}.properties.${field}`,
        )
      ) {
        return err(violationsOverflow());
      }
      valid = false;
    }
  }
  const elementFor = (field: string): string =>
    `entities.${shape.entity}.properties.${field}`;
  for (const field of Object.keys(shape.properties)) {
    const prop = shape.properties[field];
    if (prop === undefined) continue;
    const value = record[field];
    if (value === undefined) continue;
    if (value === null) {
      // A required property that is null was already counted once as
      // `missing_required`; any other property accepts no explicit null.
      if (shape.required_properties.includes(field)) continue;
      if (!collector.add(shape.entity, "invalid_type", elementFor(field))) {
        return err(violationsOverflow());
      }
      valid = false;
      continue;
    }
    let typeOk: boolean;
    switch (prop.type) {
      case "string":
        typeOk = typeof value === "string";
        break;
      case "uuid":
        typeOk = typeof value === "string" && UUID_RE.test(value);
        break;
      case "number":
        typeOk = typeof value === "number" && Number.isFinite(value);
        break;
      case "boolean":
        typeOk = typeof value === "boolean";
        break;
      case "enum":
        typeOk = typeof value === "string";
        break;
    }
    if (!typeOk) {
      if (!collector.add(shape.entity, "invalid_type", elementFor(field))) {
        return err(violationsOverflow());
      }
      valid = false;
      continue;
    }
    if (
      prop.type === "enum" &&
      prop.allowed_values !== undefined &&
      !(prop.allowed_values as readonly unknown[]).includes(value)
    ) {
      if (!collector.add(shape.entity, "disallowed_value", elementFor(field))) {
        return err(violationsOverflow());
      }
      valid = false;
      continue;
    }
    if (customFormatCheck !== undefined) {
      let allowed: boolean;
      try {
        allowed = customFormatCheck(prop.type, value) === true;
      } catch {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            elementFor(field),
            `the injected customFormatCheck port threw at ${elementFor(field)}`,
          ),
        );
      }
      if (!allowed) {
        if (!collector.add(shape.entity, "invalid_type", elementFor(field))) {
          return err(violationsOverflow());
        }
        valid = false;
      }
    }
  }
  return ok(valid);
}

/** Records implicated by a link violation, by index into the source/target lists. */
interface LinkImplication {
  readonly sourceIndices: ReadonlySet<number>;
  readonly targetIndices: ReadonlySet<number>;
}

/**
 * Evaluate one outgoing link against decoded source/target records. Returns
 * the per-record indices implicated by each violation so callers can exclude
 * those records from `valid_count` — including target-side records for
 * cardinalities that constrain targets.
 */
function checkLink(
  shape: EntityShape,
  link: LinkTargetShape,
  targetRecords: readonly Record<string, unknown>[],
  sourceRecords: readonly Record<string, unknown>[],
  collector: ViolationCollector,
  clock: DecodeClock,
): Result<LinkImplication> {
  const sourceCounts = new Map<unknown, number>();
  for (const record of sourceRecords) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const value = record[link.from_field];
    if (!isJoinable(value)) continue;
    sourceCounts.set(value, (sourceCounts.get(value) ?? 0) + 1);
  }
  const targetCounts = new Map<unknown, number>();
  for (const record of targetRecords) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const value = record[link.to_field];
    if (!isJoinable(value)) continue;
    targetCounts.set(value, (targetCounts.get(value) ?? 0) + 1);
  }
  const sourceImplicated = new Set<number>();
  const targetImplicated = new Set<number>();
  let unresolved = 0;
  for (let i = 0; i < sourceRecords.length; i++) {
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const record = sourceRecords[i];
    if (record === undefined) continue;
    const value = record[link.from_field];
    if (!isJoinable(value)) continue;
    if (!targetCounts.has(value)) {
      unresolved += 1;
      sourceImplicated.add(i);
    }
  }
  if (unresolved > 0) {
    if (
      !collector.add(
        shape.entity,
        "unresolved_link_target",
        `links.${link.name}`,
        unresolved,
      )
    ) {
      return err(violationsOverflow());
    }
  }
  let sourceOffending = 0;
  let targetOffending = 0;
  const constrainSource =
    link.cardinality === "one_to_one" || link.cardinality === "one_to_many";
  const constrainTarget =
    link.cardinality === "one_to_one" || link.cardinality === "many_to_one";
  if (constrainSource) {
    for (let i = 0; i < sourceRecords.length; i++) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
      const record = sourceRecords[i];
      if (record === undefined) continue;
      const value = record[link.from_field];
      if (!isJoinable(value)) continue;
      if ((sourceCounts.get(value) ?? 0) > 1) {
        sourceOffending += 1;
        sourceImplicated.add(i);
      }
    }
  }
  if (constrainTarget) {
    for (let i = 0; i < targetRecords.length; i++) {
      const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!budget.success) return budget;
      const record = targetRecords[i];
      if (record === undefined) continue;
      const value = record[link.to_field];
      if (!isJoinable(value)) continue;
      if ((targetCounts.get(value) ?? 0) > 1) {
        targetOffending += 1;
        targetImplicated.add(i);
      }
    }
  }
  // Source-side cardinality violations belong to the link's source entity;
  // target-side violations are attributed to the TARGET entity (its records
  // are implicated and excluded from its valid_count). Both adds share the
  // same (kind, element) key, so the aggregated entry retains the total count.
  if (sourceOffending > 0) {
    if (
      !collector.add(
        shape.entity,
        "cardinality_violation",
        `links.${link.name}`,
        sourceOffending,
      )
    ) {
      return err(violationsOverflow());
    }
  }
  if (targetOffending > 0) {
    if (
      !collector.add(
        link.target_entity,
        "cardinality_violation",
        `links.${link.name}`,
        targetOffending,
      )
    ) {
      return err(violationsOverflow());
    }
  }
  return ok({
    sourceIndices: sourceImplicated,
    targetIndices: targetImplicated,
  });
}

/**
 * Check an already-decoded offline sample export against the declarative
 * shapes derived from a `Validated<OntologyDocument>`.
 */
export function checkSampleShapes(
  doc: Validated<OntologyDocument>,
  sampleInput: unknown,
  options: CheckSampleShapesOptions,
): Result<SampleShapeReport> {
  const opts = validateStrictOptions(options);
  if (!opts.success) return opts;
  if (
    opts.value.requireCustomFormatCheck === true &&
    typeof opts.value.customFormatCheck !== "function"
  ) {
    return err(
      new OntologyCodecError(
        "UNSUPPORTED_TYPE",
        "options.customFormatCheck",
        "requireCustomFormatCheck was requested without a customFormatCheck function",
      ),
    );
  }
  const clockResult = buildClock(opts.value.now ?? Date.now);
  if (!clockResult.success) return clockResult;
  const clock: DecodeClock = clockResult.value;
  const docValid = validateDocument(doc, opts.value.isProxy);
  if (!docValid.success) return docValid;
  const shapes = buildShapeSet(docValid.value);
  const knownEntities = new Set(shapes.entities.map((e) => e.entity));
  const sample = decodeSample(
    sampleInput,
    knownEntities,
    opts.value.isProxy,
    clock,
  );
  if (!sample.success) return sample;

  const collector = new ViolationCollector();
  const recordCounts = new Map<string, number>();
  const validCounts = new Map<string, number>();
  // Per-record property validity (true = passed the property checks).
  const validFlags = new Map<string, boolean[]>();
  // Record indices implicated by link violations, per entity — these records
  // are excluded from the relevant entity's `valid_count`.
  const implicated = new Map<string, Set<number>>();

  // Property pass. The budget is checked during evaluation's entity/record
  // traversal as well — evaluation must never run unbounded after decoding.
  for (const shape of shapes.entities) {
    const records = sample.value.records.get(shape.entity) ?? [];
    recordCounts.set(shape.entity, records.length);
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    const flags: boolean[] = [];
    for (const record of records) {
      const recordBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
      if (!recordBudget.success) return recordBudget;
      const checked = checkRecord(
        shape,
        record,
        collector,
        opts.value.customFormatCheck,
      );
      if (!checked.success) return checked;
      flags.push(checked.value);
    }
    validFlags.set(shape.entity, flags);
  }

  // Link pass. An absent KNOWN target entity means zero records, so a
  // non-null source join value resolves against an empty target list and is
  // reported as unresolved — the link is never silently skipped.
  for (const shape of shapes.entities) {
    const records = sample.value.records.get(shape.entity) ?? [];
    const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
    if (!budget.success) return budget;
    for (const link of shape.links) {
      const targetRecords = sample.value.records.get(link.target_entity) ?? [];
      const linked = checkLink(
        shape,
        link,
        targetRecords,
        records,
        collector,
        clock,
      );
      if (!linked.success) return linked;
      if (linked.value.sourceIndices.size > 0) {
        const set = implicated.get(shape.entity) ?? new Set<number>();
        for (const index of linked.value.sourceIndices) set.add(index);
        implicated.set(shape.entity, set);
      }
      if (linked.value.targetIndices.size > 0) {
        const set = implicated.get(link.target_entity) ?? new Set<number>();
        for (const index of linked.value.targetIndices) set.add(index);
        implicated.set(link.target_entity, set);
      }
    }
  }

  // valid_count excludes records implicated by link violations, on both the
  // source and the constrained target side.
  for (const shape of shapes.entities) {
    const flags = validFlags.get(shape.entity) ?? [];
    const bad = implicated.get(shape.entity);
    let validCount = 0;
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === true && !(bad !== undefined && bad.has(i))) {
        validCount += 1;
      }
    }
    validCounts.set(shape.entity, validCount);
  }

  const entitySummaries: EntityShapeCheckSummary[] = shapes.entities.map(
    (shape) => ({
      entity: shape.entity,
      record_count: recordCounts.get(shape.entity) ?? 0,
      valid_count: validCounts.get(shape.entity) ?? 0,
      violation_counts: { ...collector.countsFor(shape.entity) },
    }),
  );
  const violations = collector.sorted();
  const report: SampleShapeReport = {
    schema_version: "1.0",
    status: violations.length === 0 ? "valid" : "violations",
    entity_summaries: entitySummaries,
    violations,
  };
  return ok(report);
}

// ---------------------------------------------------------------------------
// Report serialisation
// ---------------------------------------------------------------------------

function refuseNonNegativeCount(value: unknown, path: string): Result<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a non-negative safe integer at ${path}`,
      ),
    );
  }
  return ok(value);
}

function checkExactKeys(
  keys: readonly string[],
  allowed: readonly string[],
  path: string,
): Result<null> {
  for (const key of keys) {
    if (!allowed.includes(key)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${key}`,
          `refusing unknown key "${key}" at ${path}`,
        ),
      );
    }
  }
  for (const key of allowed) {
    if (!keys.includes(key)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${key}`,
          `missing required field "${key}" at ${path}.${key}`,
        ),
      );
    }
  }
  return ok(null);
}

function validateSummary(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  nodes: { count: number },
): Result<EntityShapeCheckSummary> {
  nodes.count += 1;
  if (nodes.count > MAX_TOTAL_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `report exceeds MAX_TOTAL_NODES (${MAX_TOTAL_NODES})`,
      ),
    );
  }
  const plain = readPlainObject(raw, SUMMARY_KEYS.length, path, isProxy);
  if (!plain.success) return plain;
  const keys = checkExactKeys(plain.value.keys, SUMMARY_KEYS, path);
  if (!keys.success) return keys;
  const entity = readBoundedString(
    plain.value.record.entity,
    `${path}.entity`,
    isProxy,
  );
  if (!entity.success) return entity;
  const recordCount = refuseNonNegativeCount(
    plain.value.record.record_count,
    `${path}.record_count`,
  );
  if (!recordCount.success) return recordCount;
  const validCount = refuseNonNegativeCount(
    plain.value.record.valid_count,
    `${path}.valid_count`,
  );
  if (!validCount.success) return validCount;
  const countsPlain = readPlainObject(
    plain.value.record.violation_counts,
    VIOLATION_COUNT_KEYS.length,
    `${path}.violation_counts`,
    isProxy,
  );
  if (!countsPlain.success) return countsPlain;
  nodes.count += 1;
  const countsKeys = checkExactKeys(
    countsPlain.value.keys,
    VIOLATION_COUNT_KEYS,
    `${path}.violation_counts`,
  );
  if (!countsKeys.success) return countsKeys;
  const violationCounts = emptyCounts();
  for (const kind of SHAPE_VIOLATION_KINDS) {
    const count = refuseNonNegativeCount(
      countsPlain.value.record[kind],
      `${path}.violation_counts.${kind}`,
    );
    if (!count.success) return count;
    violationCounts[kind] = count.value;
  }
  return ok({
    entity: entity.value,
    record_count: recordCount.value,
    valid_count: validCount.value,
    violation_counts: Object.freeze(violationCounts),
  });
}

function validateViolation(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  nodes: { count: number },
): Result<ShapeViolationSummary> {
  nodes.count += 1;
  if (nodes.count > MAX_TOTAL_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `report exceeds MAX_TOTAL_NODES (${MAX_TOTAL_NODES})`,
      ),
    );
  }
  const plain = readPlainObject(raw, VIOLATION_KEYS.length, path, isProxy);
  if (!plain.success) return plain;
  const keys = checkExactKeys(plain.value.keys, VIOLATION_KEYS, path);
  if (!keys.success) return keys;
  const kindRaw = readBoundedString(
    plain.value.record.kind,
    `${path}.kind`,
    isProxy,
  );
  if (!kindRaw.success) return kindRaw;
  if (!SHAPE_VIOLATION_KINDS.includes(kindRaw.value as ShapeViolationKind)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.kind`,
        `expected a known shape violation kind at ${path}.kind`,
      ),
    );
  }
  const element = readBoundedString(
    plain.value.record.element,
    `${path}.element`,
    isProxy,
  );
  if (!element.success) return element;
  const count = refuseNonNegativeCount(
    plain.value.record.count,
    `${path}.count`,
  );
  if (!count.success) return count;
  return ok({
    kind: kindRaw.value as ShapeViolationKind,
    element: element.value,
    count: count.value,
  });
}

/**
 * Recursively decode the EXACT `SampleShapeReport` schema into a detached
 * plain-data copy. At every nested object and array the value is proxy-gated
 * and read through own-property descriptors only; accessors, proxies,
 * polluting or unknown keys, sparse arrays, and out-of-schema values are
 * refused with typed errors. Depth, node, string, and collection bounds are
 * explicit. Validation never throws and never echoes sample values.
 */
function validateReportCopy(
  report: unknown,
  isProxy: IsProxyDetector,
): Result<SampleShapeReport> {
  // `Array.isArray` throws for a revoked Proxy; the detector is available, but
  // the array check itself must still be inside a catching boundary so the
  // public entry point returns a typed error instead of throwing.
  let isArray: boolean;
  try {
    isArray = Array.isArray(report);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "report",
        "reflection threw while inspecting report (revoked or hostile Proxy)",
      ),
    );
  }
  if (report === null || typeof report !== "object" || isArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "report",
        `expected a report object at report, got ${
          report === null ? "null" : isArray ? "an array" : typeof report
        }`,
      ),
    );
  }
  const gate = proxyGate(report, "report", isProxy);
  if (gate) return err(gate);
  const root = readPlainObject(report, REPORT_KEYS.length, "report", isProxy);
  if (!root.success) return root;
  const nodes = { count: 1 };
  if (nodes.count > MAX_TOTAL_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "report",
        `report exceeds MAX_TOTAL_NODES (${MAX_TOTAL_NODES})`,
      ),
    );
  }
  const keys = checkExactKeys(root.value.keys, REPORT_KEYS, "report");
  if (!keys.success) return keys;
  const record = root.value.record;
  const schemaVersion = readBoundedString(
    record.schema_version,
    "report.schema_version",
    isProxy,
  );
  if (!schemaVersion.success) return schemaVersion;
  if (schemaVersion.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.schema_version",
        'expected "1.0" at report.schema_version',
      ),
    );
  }
  const statusRaw = readBoundedString(record.status, "report.status", isProxy);
  if (!statusRaw.success) return statusRaw;
  if (statusRaw.value !== "valid" && statusRaw.value !== "violations") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "report.status",
        'expected "valid" or "violations" at report.status',
      ),
    );
  }
  const summariesRaw = readDenseArray(
    record.entity_summaries,
    MAX_ENTITIES,
    "report.entity_summaries",
    isProxy,
  );
  if (!summariesRaw.success) return summariesRaw;
  nodes.count += 1;
  const summaries: EntityShapeCheckSummary[] = [];
  for (let i = 0; i < summariesRaw.value.length; i++) {
    const path = `report.entity_summaries[${i}]`;
    const summary = validateSummary(
      summariesRaw.value[i],
      path,
      isProxy,
      nodes,
    );
    if (!summary.success) return summary;
    summaries.push(summary.value);
  }
  const violationsRaw = readDenseArray(
    record.violations,
    MAX_SHAPE_VIOLATIONS,
    "report.violations",
    isProxy,
  );
  if (!violationsRaw.success) return violationsRaw;
  nodes.count += 1;
  const violations: ShapeViolationSummary[] = [];
  for (let i = 0; i < violationsRaw.value.length; i++) {
    const path = `report.violations[${i}]`;
    const violation = validateViolation(
      violationsRaw.value[i],
      path,
      isProxy,
      nodes,
    );
    if (!violation.success) return violation;
    violations.push(violation.value);
  }
  return ok({
    schema_version: "1.0",
    status: statusRaw.value,
    entity_summaries: Object.freeze(summaries),
    violations: Object.freeze(violations),
  });
}

/**
 * Serialise a `SampleShapeReport` deterministically: the report is decoded
 * into a detached plain-data copy through own descriptors only (nested
 * hostile input can never run during serialisation), then emitted with
 * `serializeBriefJson` plus a trailing newline.
 */
export function serializeSampleShapeReport(
  report: SampleShapeReport,
  options: SerializeSampleShapeReportOptions,
): Result<string> {
  const opts = validateStrictOptions(options);
  if (!opts.success) return opts;
  const copy = validateReportCopy(report, opts.value.isProxy);
  if (!copy.success) return copy;
  return ok(`${serializeBriefJson(copy.value)}\n`);
}
