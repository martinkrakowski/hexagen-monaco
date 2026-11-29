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
 * Deterministically map a raw (possibly decorated) column type to an
 * ontology property type. Normalisation: trim, lowercase, strip any
 * parenthesised precision/scale suffix such as `(255)` or `(10,2)`. Unknown
 * base types fall back safely to `"string"` — an unknown state is never
 * treated as a numeric/boolean fact.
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
  if (base === "enum") return "enum";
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
    return ok(file.content ?? "");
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
 * Deterministically propose ENTITIES from a validated snapshot: every table
 * that does not already map to an existing ontology entity (exact or unique
 * case-insensitive match on either the table name or its PascalCase
 * derivation) becomes a `pending` proposal. Properties are sorted by column
 * name, `identity_keys` are emitted sorted by code point (canonical —
 * reversing the input `primary_key` order yields byte-identical output),
 * evidence is deterministically sorted and capped at
 * `MAX_EVIDENCE_PER_PROPOSAL`, the run is capped at `MAX_PROPOSALS`, and the
 * result is sorted by `(provenance.source, name, source_table)`. The result
 * is review data only — `.architecture/ontology.yaml` is never mutated.
 */
export function proposeEntities(
  ontology: Validated<OntologyDocument>,
  snapshot: Validated<SchemaSnapshot>,
  options?: ProposeEntitiesOptions,
): Result<readonly EntityProposal[]> {
  const nowFn = options?.now ?? Date.now;
  const clock: DecodeClock = { now: nowFn, startMs: nowFn() };

  // Optional port: when opted in, the mapper MUST be a function.
  if (options?.useCustomTypeMapper === true) {
    if (typeof options.mapColumnType !== "function") {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          "mapColumnType",
          "useCustomTypeMapper requested but mapColumnType is not a function",
        ),
      );
    }
  }
  const mapType = (rawType: string): OntologyPropertyType =>
    options?.useCustomTypeMapper === true && options.mapColumnType !== undefined
      ? options.mapColumnType(rawType)
      : mapColumnTypeToOntologyType(rawType);

  const doc: OntologyDocument = ontology.value;
  const snap: SchemaSnapshot = snapshot.value;

  const entitiesByName = new Map<string, OntologyEntity>();
  for (const entity of doc.entities) entitiesByName.set(entity.name, entity);
  const entityIndex = buildEntityIndex(doc.entities);

  // Parse-budget wall: checked once before the table loop and once before the
  // success return (the loop body is bounded by the decoder's table cap).
  const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!budget.success) return budget;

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
      properties[column.name] = {
        type: mapType(column.type),
        source_type: column.type,
      };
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
      compareCodePoint(a.source_table, b.source_table),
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
    proposals,
  };
  return ok(serializeBriefJson(document));
}
