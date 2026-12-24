// packages/ontology/src/core/EntityProposals.ts
//
// HXO15b: pure, environment-agnostic deterministic ENTITY proposal
// generation from a decoded offline `SchemaSnapshot` (structural metadata
// only — never sample values). Proposals are review DATA written to
// `.architecture/ontology.discovery-review.json`; `.architecture/ontology.yaml`
// is never mutated here. ZERO `node:*`, filesystem, or network imports — this
// file is portable to a browser, a worker, or a Node process (layer rule:
// core/ is pure).
//
// The decode and the parse-budget wall are reused verbatim from
// `LinkProposals.ts` (`decodeSchemaSnapshot`, `checkBudget`, `DecodeClock`)
// so entity proposals share the exact trust boundary as link proposals.

import {
  err,
  ok,
  OntologyCodecError,
  type OntologyDocument,
  type OntologyEntity,
  type OntologyPropertyType,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import { compareCodePoint, safeEcho } from "./OntologyCodec.js";
import {
  checkBudget,
  DecodeClock,
  DISCOVERY_DATA_ONLY_NOTICE,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_EVIDENCE_PER_PROPOSAL,
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  type SchemaSnapshot,
} from "./LinkProposals.js";
import type { OntologyFileReader } from "./OntologyDrift.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Proposal types
// ---------------------------------------------------------------------------

export type EntityProposalStatus = "pending" | "accepted" | "rejected";

export type EntityProposalEvidenceKind = "table_schema" | "primary_key";

export interface EntityProposalEvidence {
  readonly kind: EntityProposalEvidenceKind;
  readonly column?: string;
  readonly detail: string;
}

export interface EntityProposalProvenance {
  /** Snapshot source identifier the proposal was derived from. */
  readonly source: string;
  /** Bounded path of the observation inside the snapshot. */
  readonly path: string;
}

export interface EntityProposalProperty {
  readonly type: OntologyPropertyType;
  readonly source_type: string;
}

export interface EntityProposal {
  readonly name: string;
  readonly source_table: string;
  readonly properties: Readonly<Record<string, EntityProposalProperty>>;
  readonly identity_keys: readonly string[];
  readonly evidence: readonly EntityProposalEvidence[];
  readonly status: EntityProposalStatus;
  readonly provenance: EntityProposalProvenance;
}

export interface EntityProposalReviewDocument {
  readonly schema_version: "1.0";
  readonly target: string;
  readonly data_only_notice: string;
  readonly proposals: readonly EntityProposal[];
}

export interface ProposeEntitiesOptions {
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
  /** When true, `mapColumnType` MUST be provided — an absent port is a refusal. */
  readonly useCustomTypeMapper?: boolean;
  /** Optional custom column-type → ontology-type mapper port. */
  readonly mapColumnType?: (rawType: string) => OntologyPropertyType;
}

/**
 * Infrastructure command port for discovery: returns the discovery output
 * (e.g. decoded snapshot JSON text) directly or as a typed `Result`. May
 * throw, in which case the caller fails closed.
 */
export type DiscoveryCommandRunner = () =>
  | string
  | Result<string, OntologyCodecError>;

// ---------------------------------------------------------------------------
// Column-type mapping
// ---------------------------------------------------------------------------

/** Numeric base types that map to the `"number"` ontology property type. */
const NUMBER_BASE_TYPES: ReadonlySet<string> = new Set([
  "number",
  "int",
  "integer",
  "bigint",
  "smallint",
  "float",
  "double",
  "decimal",
  "numeric",
  "real",
  "double precision",
  "float4",
  "float8",
  "int2",
  "int4",
  "int8",
  "serial",
  "bigserial",
  "smallserial",
]);

/** String-ish base types that map to the `"string"` ontology property type. */
const STRING_BASE_TYPES: ReadonlySet<string> = new Set([
  "string",
  "text",
  "varchar",
  "char",
  "character varying",
  "citext",
  "date",
  "timestamp",
  "timestamptz",
]);

/**
 * Property types an entity proposal property can represent. `"enum"` is
 * deliberately excluded: `EntityProposalProperty` carries no
 * `enum_values`, and the codec refuses an enum property without them, so
 * an `"enum"` mapper result cannot be represented downstream and is
 * refused instead of silently producing un-decodable review data.
 */
const MAPPABLE_PROPERTY_TYPES: ReadonlySet<string> = new Set([
  "string",
  "uuid",
  "number",
  "boolean",
]);

/**
 * Deterministically map a raw (possibly decorated) column type to an
 * ontology property type. Normalisation: trim, lowercase, strip any
 * parenthesised precision/scale suffix such as `(255)` or `(10,2)`. Unknown
 * base types fall back safely to `"string"` — an unknown state is never
 * treated as a numeric/boolean fact. `enum` also falls back to `"string"`:
 * the default mapper never returns `"enum"`, because a proposal property
 * has no `enum_values` to back it.
 */
export function mapColumnTypeToOntologyType(
  rawType: string,
): OntologyPropertyType {
  const base = rawType
    .trim()
    .toLowerCase()
    .replace(/\(.*\)$/, "")
    .trim();
  if (base === "uuid") return "uuid";
  if (base === "boolean" || base === "bool") return "boolean";
  if (NUMBER_BASE_TYPES.has(base)) return "number";
  if (STRING_BASE_TYPES.has(base)) return "string";
  // Safe structural fallback: unknown types are treated as opaque strings.
  return "string";
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/**
 * Deterministic PascalCase derivation from a snake_case table name: split on
 * `_`, uppercase the first character of every non-empty segment, keep the
 * remaining characters exactly as they appear.
 */
export function toPascalCase(tableName: string): string {
  return tableName
    .split("_")
    .filter((segment) => segment.length > 0)
    .map((segment) =>
      segment.length === 1
        ? segment.toUpperCase()
        : segment[0].toUpperCase() + segment.slice(1),
    )
    .join("");
}

// ---------------------------------------------------------------------------
// Ports (fail-closed)
// ---------------------------------------------------------------------------

/**
 * Read a discovery input file through the injected `OntologyFileReader`.
 * Fail-closed: `exists: false`, a thrown read, or an `err(...)` read are all
 * `HOSTILE_INPUT` refusals at the given path — an unreadable file is never
 * treated as missing.
 */
export function readSnapshotInput(
  relativePath: string,
  readFile: OntologyFileReader,
): Result<string> {
  // Every read of values returned by the injected reader — including the
  // `in` check, the `.success`/`.error`/`.exists` property reads — is inside
  // the try/catch so a throwing Proxy trap or getter yields the typed
  // refusal instead of escaping as an exception.
  let read: unknown;
  try {
    read = readFile(relativePath);
    if (
      read !== null &&
      typeof read === "object" &&
      "success" in (read as Record<string, unknown>)
    ) {
      const result = read as Result<unknown, OntologyCodecError>;
      if (!result.success) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            relativePath,
            `discovery file read refused at ${relativePath}: ${result.error.message}`,
          ),
        );
      }
      read = result.value;
    }
    const file = read as { exists: boolean; content?: string } | null;
    if (file === null || typeof file !== "object" || file.exists !== true) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          relativePath,
          `discovery file is unreadable at ${relativePath} — refusing to treat it as missing`,
        ),
      );
    }
    // A record that claims to exist but carries missing or non-string
    // content is not an empty file — it is a malformed read. Fail closed
    // instead of succeeding with "".
    if (typeof file.content !== "string") {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          relativePath,
          `discovery file at ${relativePath} has missing or non-string content — refusing to treat it as empty`,
        ),
      );
    }
    return ok(file.content);
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        relativePath,
        `discovery file read threw at ${relativePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
}

/**
 * Run the optional discovery command port. A missing runner is an
 * `UNSUPPORTED_TYPE` refusal; an `err(...)`, throwing, empty, or
 * whitespace-only command output is a `MALFORMED_ONTOLOGY` refusal at
 * `"command"`.
 */
export function runDiscoveryCommandPort(
  runner?: DiscoveryCommandRunner,
): Result<string> {
  if (runner === undefined) {
    return err(
      new OntologyCodecError(
        "UNSUPPORTED_TYPE",
        "runDiscoveryCommand",
        "no discovery command runner was provided for the requested operation",
      ),
    );
  }
  // Every read of the runner's outcome — the `"success" in` probe and the
  // `.success` / `.error` property reads — is inside the try/catch so a
  // throwing Proxy or getter yields the typed refusal instead of an escape.
  let outcome: unknown;
  try {
    outcome = runner();
    if (
      outcome !== null &&
      typeof outcome === "object" &&
      "success" in (outcome as Record<string, unknown>)
    ) {
      const result = outcome as Result<string, OntologyCodecError>;
      if (!result.success) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            "command",
            `discovery command refused: ${result.error.message}`,
          ),
        );
      }
      outcome = result.value;
    }
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "command",
        `discovery command threw: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
  let value: string | null = null;
  if (typeof outcome === "string") {
    value = outcome;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "command",
        "discovery command produced empty or non-string output",
      ),
    );
  }
  return ok(value);
}

// ---------------------------------------------------------------------------
// proposeEntities
// ---------------------------------------------------------------------------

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

function compareEvidence(
  a: EntityProposalEvidence,
  b: EntityProposalEvidence,
): number {
  return (
    compareCodePoint(a.kind, b.kind) ||
    compareCodePoint(a.column ?? "", b.column ?? "") ||
    compareCodePoint(a.detail, b.detail)
  );
}

/**
 * Proposal-count bound guard, exported for direct testing: the snapshot
 * decoder caps tables at `MAX_DISCOVERY_TABLES` (64), which is below
 * `MAX_PROPOSALS` (128), so the bound is unreachable through
 * `proposeEntities` itself — tests exercise this guard directly.
 */
export function refuseOverMaxProposals(
  count: number,
  tablePath: string,
): Result<void> {
  if (count < MAX_PROPOSALS) return ok(undefined);
  return err(
    new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "MAX_PROPOSALS",
      `proposal count exceeds MAX_PROPOSALS (${MAX_PROPOSALS}) at ${tablePath}`,
    ),
  );
}

/**
 * Read the option fields once, through own data-property descriptors, so an
 * options object with accessors or a throwing reflection is a typed refusal
 * rather than an escaping exception.
 */
function readProposeEntitiesOptions(
  options: unknown,
): Result<ProposeEntitiesOptions> {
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
        "options must be a plain object",
      ),
    );
  }
  const out: Record<string, unknown> = {};
  for (const key of ["now", "useCustomTypeMapper", "mapColumnType"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(options, key);
    } catch (cause) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `options.${key}`,
          `reflection threw while reading options.${key}: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `options.${key}`,
          `options.${key} must be a data property (accessors are never invoked)`,
        ),
      );
    }
    out[key] = desc.value;
  }
  return ok(out as ProposeEntitiesOptions);
}

/**
 * Deterministically propose ENTITIES from a validated snapshot: every table
 * that does not already map to an existing ontology entity (exact or unique
 * case-insensitive match on either the table name or its PascalCase
 * derivation) becomes a `pending` proposal. Properties are sorted by column
 * name, `identity_keys` are emitted sorted by code point (canonical —
 * reversing the input `primary_key` order yields byte-identical output),
 * evidence is deterministically sorted and capped at
 * `MAX_EVIDENCE_PER_PROPOSAL`, the run is capped at `MAX_PROPOSALS`, and the
 * result is sorted by `(provenance.source, name, source_table)` with a
 * canonical tie-breaker, so the output is deterministic regardless of input
 * order. Duplicate table names, primary keys naming absent columns, and
 * unrepresentable mapper results (`"enum"`, non-string, throwing) are
 * refused with typed errors; a throwing or non-finite injected clock is
 * likewise refused, never an escaping exception. The result
 * is review data only — `.architecture/ontology.yaml` is never mutated.
 */
export function proposeEntities(
  ontology: Validated<OntologyDocument>,
  snapshot: Validated<SchemaSnapshot>,
  options?: ProposeEntitiesOptions,
): Result<readonly EntityProposal[]> {
  const readOpts = readProposeEntitiesOptions(options);
  if (!readOpts.success) return readOpts;
  const opts = readOpts.value;
  const nowFn = opts.now ?? Date.now;
  // The injected clock is untrusted: a throw or a non-finite reading at
  // initialisation is a typed refusal, never an escaping exception. (The
  // budget checks themselves guard `clock.now()` through `checkBudget`.)
  let startMs: number;
  try {
    startMs = nowFn();
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "now",
        `injected clock threw at initialisation: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    );
  }
  if (!Number.isFinite(startMs)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "now",
        "injected clock returned a non-finite time at initialisation",
      ),
    );
  }
  const clock: DecodeClock = { now: nowFn, startMs };

  // Optional port: when opted in, the mapper MUST be a function.
  if (opts.useCustomTypeMapper === true) {
    if (typeof opts.mapColumnType !== "function") {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          "mapColumnType",
          "useCustomTypeMapper requested but mapColumnType is not a function",
        ),
      );
    }
  }
  const mapType = (rawType: string): Result<OntologyPropertyType> => {
    if (opts.useCustomTypeMapper === true && opts.mapColumnType !== undefined) {
      // The custom mapper is an injected port: a throw, a non-string
      // result, or an unrepresentable `"enum"` result is a typed refusal,
      // never an escaping exception and never un-decodable review data.
      let mapped: unknown;
      try {
        mapped = opts.mapColumnType(rawType);
      } catch (cause) {
        return err(
          new OntologyCodecError(
            "UNSUPPORTED_TYPE",
            "mapColumnType",
            `custom type mapper threw for ${safeEcho(rawType)}: ${cause instanceof Error ? cause.message : String(cause)}`,
          ),
        );
      }
      if (typeof mapped !== "string" || !MAPPABLE_PROPERTY_TYPES.has(mapped)) {
        return err(
          new OntologyCodecError(
            "UNSUPPORTED_TYPE",
            "mapColumnType",
            `custom type mapper returned an invalid property type ${safeEcho(mapped)} for ${safeEcho(rawType)}`,
          ),
        );
      }
      if (mapped === "enum") {
        return err(
          new OntologyCodecError(
            "UNSUPPORTED_TYPE",
            "mapColumnType",
            `custom type mapper returned "enum" for ${safeEcho(rawType)} — an entity proposal property cannot represent enum values (no enum_values)`,
          ),
        );
      }
      // Membership in MAPPABLE_PROPERTY_TYPES was just verified; the Set
      // does not narrow, so the validated value is asserted once here.
      return ok(mapped as OntologyPropertyType);
    }
    // The default mapper never returns "enum" (see
    // `mapColumnTypeToOntologyType`), so it needs no mappability re-check.
    return ok(mapColumnTypeToOntologyType(rawType));
  };

  const doc: OntologyDocument = ontology.value;
  const snap: SchemaSnapshot = snapshot.value;

  const entitiesByName = new Map<string, OntologyEntity>();
  for (const entity of doc.entities) entitiesByName.set(entity.name, entity);
  const entityIndex = buildEntityIndex(doc.entities);

  // Parse-budget wall: checked once before the table loop and once before the
  // success return (the loop body is bounded by the decoder's table cap).
  const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!budget.success) return budget;

  // Duplicate table names make the output order depend on the input order
  // (two proposals with identical sort keys could still differ in their
  // properties) and produce ambiguous review data — refuse them up front,
  // folded case-insensitively like column names. Each snapshot carries a
  // single source, so the duplicate is per source by construction.
  const seenTables = new Set<string>();
  for (const table of snap.tables) {
    const folded = toPascalCase(table.name).toLowerCase();
    if (seenTables.has(folded) || seenTables.has(table.name.toLowerCase())) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          "tables",
          `duplicate table name ${safeEcho(table.name)} in snapshot source ${safeEcho(snap.source)}`,
        ),
      );
    }
    seenTables.add(folded);
    seenTables.add(table.name.toLowerCase());
  }

  const proposals: EntityProposal[] = [];

  for (const table of snap.tables) {
    const pascalName = toPascalCase(table.name);
    // Skip tables that already map to an existing entity: exact name match,
    // or a unique case-insensitive match on either the table name or its
    // PascalCase derivation (an ambiguous fold never claims a skip).
    const exactTable = entitiesByName.get(table.name);
    const exactPascal = entitiesByName.get(pascalName);
    const foldedTable = entityIndex.get(table.name.toLowerCase());
    const foldedPascal = entityIndex.get(pascalName.toLowerCase());
    const alreadyMapped =
      exactTable !== undefined ||
      exactPascal !== undefined ||
      (foldedTable !== undefined && foldedTable !== null) ||
      (foldedPascal !== undefined && foldedPascal !== null);
    if (alreadyMapped) continue;

    if (proposals.length >= MAX_PROPOSALS) {
      const over = refuseOverMaxProposals(
        proposals.length,
        `tables.${safeEcho(table.name)}`,
      );
      if (!over.success) return over;
    }

    // Duplicate column names would silently overwrite each other in the
    // properties record — refuse here, in `proposeEntities`, rather than in
    // the shared decoder, whose behaviour link proposals keep unchanged.
    const tablePath = `tables.${safeEcho(table.name)}`;
    const seenColumns = new Set<string>();
    for (const column of table.columns) {
      const folded = column.name.toLowerCase();
      if (seenColumns.has(folded)) {
        return err(
          new OntologyCodecError(
            "DUPLICATE_NAME",
            `${tablePath}.columns`,
            `duplicate column name ${safeEcho(column.name)} at ${tablePath}.columns`,
          ),
        );
      }
      seenColumns.add(folded);
    }

    // Properties sorted by column name (code point) for canonical output.
    const sortedColumns = [...table.columns].sort((a, b) =>
      compareCodePoint(a.name, b.name),
    );
    const properties: Record<string, EntityProposalProperty> = {};
    for (const column of sortedColumns) {
      const mapped = mapType(column.type);
      if (!mapped.success) return mapped;
      properties[column.name] = {
        type: mapped.value,
        source_type: column.type,
      };
    }

    // Primary-key names are copied verbatim into `identity_keys` — a key
    // naming a column the table does not have would dangle in the review
    // output as an identity key with no matching property. Refuse instead.
    const columnNames = new Set(table.columns.map((c) => c.name));
    for (const key of table.primary_key ?? []) {
      if (!columnNames.has(key)) {
        return err(
          new OntologyCodecError(
            "UNKNOWN_FIELD",
            `${tablePath}.primary_key.${safeEcho(key)}`,
            `primary key ${safeEcho(key)} does not name a column of ${tablePath}`,
          ),
        );
      }
    }

    // Canonical identity keys: sorted by code point so reversing the input
    // primary_key order yields byte-identical output (determinism rule).
    const identityKeys = [...(table.primary_key ?? [])].sort(compareCodePoint);

    const evidence: EntityProposalEvidence[] = [
      { kind: "table_schema", detail: tablePath },
    ];
    for (const key of identityKeys) {
      evidence.push({
        kind: "primary_key",
        column: key,
        detail: `${tablePath}.primary_key.${safeEcho(key)}`,
      });
    }
    const cappedEvidence = evidence
      .sort(compareEvidence)
      .slice(0, MAX_EVIDENCE_PER_PROPOSAL);

    proposals.push({
      name: pascalName,
      source_table: table.name,
      properties,
      identity_keys: identityKeys,
      evidence: cappedEvidence,
      status: "pending",
      provenance: { source: snap.source, path: tablePath },
    });
  }

  proposals.sort(
    (a, b) =>
      compareCodePoint(a.provenance.source, b.provenance.source) ||
      compareCodePoint(a.name, b.name) ||
      compareCodePoint(a.source_table, b.source_table) ||
      // Final canonical tie-breaker: two proposals that survive the earlier
      // keys unchanged are ordered by their full serialised form, so the
      // output is deterministic regardless of the input order. Properties
      // and evidence are already emitted in canonical order, so the
      // serialisation itself is order-stable.
      compareCodePoint(JSON.stringify(a), JSON.stringify(b)),
  );
  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!finalBudget.success) return finalBudget;
  return ok(proposals);
}

// ---------------------------------------------------------------------------
// serializeEntityProposalReview
// ---------------------------------------------------------------------------

/**
 * Serialise entity proposals into the deterministic, code-point-sorted review
 * JSON at `.architecture/ontology.discovery-review.json`. The output never
 * contains sample values and never mutates `.architecture/ontology.yaml`.
 */
export function serializeEntityProposalReview(
  proposals: readonly EntityProposal[],
): Result<string> {
  const document: EntityProposalReviewDocument = {
    schema_version: "1.0",
    target: LINK_PROPOSAL_REVIEW_TARGET,
    data_only_notice: DISCOVERY_DATA_ONLY_NOTICE,
    proposals: proposals.map(projectEntityProposal),
  };
  return ok(serializeBriefJson(document));
}

/** Copy only the declared proposal fields; nothing else passes through. */
function projectEntityProposal(proposal: EntityProposal): EntityProposal {
  const properties: Record<string, EntityProposalProperty> = {};
  for (const key of Object.keys(proposal.properties)) {
    const property = proposal.properties[key];
    if (property === undefined) continue;
    properties[key] = {
      type: property.type,
      source_type: property.source_type,
    };
  }
  return {
    name: proposal.name,
    source_table: proposal.source_table,
    properties,
    identity_keys: [...proposal.identity_keys],
    evidence: proposal.evidence.map((entry) => ({
      kind: entry.kind,
      ...(entry.column === undefined ? {} : { column: entry.column }),
      detail: entry.detail,
    })),
    status: proposal.status,
    provenance: {
      source: proposal.provenance.source,
      path: proposal.provenance.path,
    },
  };
}
