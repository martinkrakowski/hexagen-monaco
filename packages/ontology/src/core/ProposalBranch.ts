// packages/ontology/src/core/ProposalBranch.ts
//
// Branch-per-proposal isolation for kinetic writes (HXO6 kinetic tool
// targets, HXO23 blast-radius tiers): a pure, environment-agnostic module
// that compiles the deterministic PostgreSQL DDL/SQL templates for a
// per-proposal branch schema and diffs untrusted row sets. ZERO Node,
// filesystem, network, or database imports — this file is portable to a
// browser, a worker, or a Node process (layer rule: core/ is pure).
//
// Hostile-input posture (mirrors BlastRadiusPolicy.ts / LinkProposals.ts):
// - every input is untrusted; reads go through own-property descriptors and
//   dense-array checks (`readPlainObject`, `readDenseArray`,
//   `readOwnDataProperty`, `readIdentifier`),
// - accessors are never invoked, Proxies are refused (fail closed), and
//   prototype-polluting keys are rejected before any descriptor read,
// - sizes, depths, node counts and wall-clock budget are bounded BEFORE any
//   per-item work,
// - the module NEVER throws: every failure path returns a typed
//   `err(OntologyCodecError)`.
//
// Branch model (the contract the SQL templates encode):
// 1. `createBranchSchemaSql` creates `branch_<proposalId>` with one
//    `CREATE TABLE ... (LIKE "public"."<table>" INCLUDING ALL)` per entity —
//    schema only, no rows — so `tenant_id` and every reserved system column
//    are preserved (D8).
// 2. `rlsSql` replays the EXACT `ALTER TABLE` / `CREATE POLICY` statements
//    emitted by `compilePostgresRlsPolicies`, schema-qualified onto the
//    branch tables, so D8 (`tenant_id` + restrictive tenant policy) and the
//    role-read policies apply identically to `main` and to the branch.
// 3. The caller populates the branch tables with the tenant-scoped row image
//    for the proposal, applies the kinetic writes there, and `diffProposalRows`
//    reports what changed.
// 4. `mergeBranchSql` converges `public` onto the branch image inside one
//    transaction: an `INSERT ... ON CONFLICT ... DO UPDATE` upsert keyed by
//    `(tenant_id, <identity keys>)` (the D8 unique index) gated by tenant
//    parity, a tenant-gated `DELETE` of rows the branch no longer holds, and
//    finally `DROP SCHEMA ... CASCADE`.
// 5. `discardBranchSql` drops the branch schema without touching `public`.

import type {
  IsProxyDetector,
  OntologyCardinality,
  OntologyDocument,
  OntologyEntity,
  OntologyLink,
  Result,
  Validated,
} from "./OntologyAst.js";
import { OntologyCodecError, err, isValidated, ok } from "./OntologyAst.js";
import { buildClock, checkBudget, validateOptions } from "./LinkProposals.js";
import {
  compilePostgresRlsPolicies,
  DEFAULT_TENANT_CLAIM,
} from "./PostgresRlsPolicies.js";
import {
  MAX_IDENTITY_KEYS,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  MAX_STRING_LENGTH,
  compareCodePoint,
  normalizeOntologyAst,
  proxyGate,
  readDenseArray,
  readIdentifier,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
} from "./OntologyCodec.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Cost bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of rows accepted per row set. */
export const MAX_BRANCH_ROWS = 1_024;

/** Hard cap on the number of columns (own keys) accepted per row. */
export const MAX_BRANCH_COLUMNS = 64;

/** Hard cap on the wall-clock milliseconds a branch operation may consume. */
export const MAX_BRANCH_BUDGET_MS = 2_000;

/** PostgreSQL identifier limit: `branch_<proposalId>` must never truncate. */
const MAX_SCHEMA_IDENTIFIER_LENGTH = 63;

/** `branch_` prefix length for the per-proposal schema identifier. */
const BRANCH_SCHEMA_PREFIX = "branch_";

/** Safe snake_case SQL table identifier (same grammar as the emitters). */
const TABLE_ID_RE = /^[a-z][a-z0-9_]*$/;

/** Strict proposal identifier: a letter, then letters/digits/underscores. */
const PROPOSAL_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** Reserved system columns the emitters add beyond declared properties. */
const RESERVED_COLUMNS: ReadonlySet<string> = new Set([
  "tenant_id",
  "source_system",
  "source_record_id",
  "source_location",
]);

/** RLS policy name suffixes (parity with PostgresRlsPolicies.ts). */
const POLICY_TENANT_SUFFIX = "_tenant_isolation";
const POLICY_ROLE_SUFFIX = "_role_read";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Options for the branch compiler and row differ — `isProxy` is REQUIRED. */
export interface ProposalBranchOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
  /**
   * Injected wall clock. When provided, the operation enforces
   * `MAX_BRANCH_BUDGET_MS`; when absent, no time budget is enforced (the
   * domain never reads the ambient clock).
   */
  readonly now?: () => number;
}

/** One planned branch table: created, RLS-parity-applied, and (optionally) merged. */
export interface ProposalBranchTablePlan {
  /** Source entity name. */
  readonly entity: string;
  /** Physical table identifier (`snakeCase(entity.name)`). */
  readonly table: string;
  /** Declared identity keys (primary-key columns), in declared order. */
  readonly primary_key_columns: readonly string[];
  /** Whether the proposal's target rows merge back into `public`. */
  readonly merged: boolean;
}

/** The deterministic branch descriptor for one proposal. */
export interface ProposalBranchDescriptor {
  readonly schema_version: "1.0";
  /** Validated proposal identifier. */
  readonly proposal_id: string;
  /** `branch_<proposalId>` — always <= 63 bytes (never truncated). */
  readonly branch_schema: string;
  /** The kinetic action whose writes the branch isolates. */
  readonly kinetic_action: string;
  /** Target entity of the kinetic action. */
  readonly target_entity: string;
  /** Physical table of the target entity. */
  readonly target_table: string;
  /** Every planned branch table, code-point sorted by table identifier. */
  readonly tables: readonly ProposalBranchTablePlan[];
  /** `CREATE SCHEMA` + per-entity `CREATE TABLE ... (LIKE "public"...)`. */
  readonly create_branch_schema_sql: string;
  /** Schema-qualified RLS parity replay of `compilePostgresRlsPolicies`. */
  readonly rls_sql: string;
  /** `BEGIN; ... COMMIT;` merge + `DROP SCHEMA ... CASCADE` template. */
  readonly merge_branch_sql: string;
  /** `DROP SCHEMA IF EXISTS ... CASCADE;` template. */
  readonly discard_branch_sql: string;
}

/**
 * One cell value of a proposal row: a scalar (string, finite number, boolean
 * or SQL `NULL`) or a bounded nested array / plain object of cells. Hostile
 * leaves (functions, symbols, non-finite numbers, unbounded nesting) are
 * refused — never echoed.
 */
export type ProposalCell =
  | string
  | number
  | boolean
  | null
  | readonly ProposalCell[]
  | ProposalCellRecord;

/** Plain-object cell: every own value is itself a bounded cell. */
export interface ProposalCellRecord {
  readonly [key: string]: ProposalCell;
}

/** One column-level change inside an updated row. */
export interface ProposalColumnChange {
  readonly column: string;
  /** Value before the proposal (absent when the column did not exist). */
  readonly before?: ProposalCell;
  /** Value after the proposal (absent when the column was removed). */
  readonly after?: ProposalCell;
}

/** One updated row, keyed by its primary-key tuple. */
export interface ProposalRowChange {
  readonly key: readonly ProposalCell[];
  readonly changes: readonly ProposalColumnChange[];
}

/** One inserted or deleted row, keyed by its primary-key tuple. */
export interface ProposalRowDiffEntry {
  readonly key: readonly ProposalCell[];
  /** The caller-supplied row image (deleted rows only). */
  readonly before?: Readonly<Record<string, ProposalCell>>;
  /** The caller-supplied row image (inserted rows only). */
  readonly after?: Readonly<Record<string, ProposalCell>>;
}

/** The pure, deterministic row diff between two row images. */
export interface ProposalRowDiff {
  /** Rows present in `afterRows` but not in `beforeRows`. */
  readonly inserted: readonly ProposalRowDiffEntry[];
  /** Rows present in both, with column-level changes. */
  readonly updated: readonly ProposalRowChange[];
  /** Rows present in `beforeRows` but not in `afterRows`. */
  readonly deleted: readonly ProposalRowDiffEntry[];
  /** Rows present in both without any column-level change. */
  readonly unchanged_count: number;
}

// ---------------------------------------------------------------------------
// Shared fail-closed helpers
// ---------------------------------------------------------------------------

interface NodeCounter {
  count: number;
}

/** Mutable clock handle threaded through a branch operation. */
interface BranchClock {
  readonly now: () => number;
  readonly startMs: number;
}

function countNode(
  counter: NodeCounter,
  path: string,
  what: string,
): Result<null> {
  counter.count += 1;
  if (counter.count > MAX_SERIALIZE_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `${what} exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
      ),
    );
  }
  return ok(null);
}

/** Validate a caller-supplied proposal identifier (strict, never truncated). */
function readProposalId(raw: unknown): Result<string> {
  if (typeof raw !== "string" || raw.length === 0) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        "proposalId",
        `proposalId must be a non-empty string matching ${PROPOSAL_ID_RE.source}, got ${
          raw === null ? "null" : typeof raw
        }`,
      ),
    );
  }
  if (raw.length > MAX_STRING_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "proposalId",
        `proposalId has ${raw.length} characters, exceeding MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
      ),
    );
  }
  if (!PROPOSAL_ID_RE.test(raw)) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        "proposalId",
        `proposalId "${safeEcho(raw)}" fails ${PROPOSAL_ID_RE.source} (SQL metacharacters are never accepted)`,
      ),
    );
  }
  const branchSchema = `${BRANCH_SCHEMA_PREFIX}${raw}`;
  if (branchSchema.length > MAX_SCHEMA_IDENTIFIER_LENGTH) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        "proposalId",
        `branch schema identifier "${branchSchema}" exceeds the 63-byte SQL identifier limit; refusing a truncated schema name`,
      ),
    );
  }
  return ok(raw);
}

/** Safe dotted JWT claim grammar (parity with PostgresRlsPolicies.ts). */
const CLAIM_RE =
  /^[A-Za-z][A-Za-z0-9_]{0,30}(\.[A-Za-z][A-Za-z0-9_]{0,30}){0,3}$/;
const MAX_CLAIM_LENGTH = 63;

/**
 * Derive the tenant claim from the validated document's canonical
 * `access.claim_mapping.tenant_claim` (same grammar and default as
 * `compilePostgresRlsPolicies`) so every merge predicate and tenant-parity
 * check reads the SAME claim the RLS policies read. All reads go through
 * own-data-property descriptors; accessors are refused, never invoked.
 */
function readTenantClaim(
  ast: OntologyDocument,
  isProxy: IsProxyDetector,
): Result<string> {
  const accessRead = readOwnDataProperty(
    ast,
    "access",
    "ontology.access",
    isProxy,
  );
  if (!accessRead.success) return accessRead;
  if (typeof accessRead.value !== "object" || accessRead.value === null) {
    return ok(DEFAULT_TENANT_CLAIM);
  }
  const mappingRead = readOwnDataProperty(
    accessRead.value,
    "claim_mapping",
    "ontology.access.claim_mapping",
    isProxy,
  );
  if (!mappingRead.success) return mappingRead;
  if (typeof mappingRead.value !== "object" || mappingRead.value === null) {
    return ok(DEFAULT_TENANT_CLAIM);
  }
  const claimRead = readOwnDataProperty(
    mappingRead.value,
    "tenant_claim",
    "ontology.access.claim_mapping.tenant_claim",
    isProxy,
  );
  if (!claimRead.success) return claimRead;
  if (claimRead.value === undefined) return ok(DEFAULT_TENANT_CLAIM);
  if (
    typeof claimRead.value !== "string" ||
    claimRead.value.length > MAX_CLAIM_LENGTH ||
    !CLAIM_RE.test(claimRead.value)
  ) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        "ontology.access.claim_mapping.tenant_claim",
        `claim name "${safeEcho(claimRead.value)}" at ontology.access.claim_mapping.tenant_claim is not a safe JWT claim name`,
      ),
    );
  }
  return ok(claimRead.value);
}

/** Fail-closed gate over the injected options bag (Proxy bags are refused). */
function gateOptions(
  options: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<null> {
  const gate = proxyGate(options, path, isProxy);
  if (gate) return err(gate);
  return ok(null);
}

/** Build the optional clock: absent when no `now` was injected. */
function buildBranchClock(
  now: (() => number) | undefined,
): Result<BranchClock | undefined> {
  if (now === undefined) return ok(undefined);
  const clock = buildClock(now);
  if (!clock.success) return clock;
  return ok(clock.value);
}

function checkBranchBudget(
  clock: BranchClock | undefined,
  path: string,
): Result<null> {
  if (clock === undefined) return ok(null);
  return checkBudget(clock, MAX_BRANCH_BUDGET_MS, path);
}

// ---------------------------------------------------------------------------
// Naming (local equivalent of the private helpers in the target emitters)
// ---------------------------------------------------------------------------

/** snake_case for SQL identifiers: `UserProfile` and `user_profile` collide. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// compileProposalBranch
// ---------------------------------------------------------------------------

interface EntityTablePlan {
  readonly entity: OntologyEntity;
  readonly tableId: string;
  readonly pkColumns: readonly string[];
}

function snakeTableId(entity: OntologyEntity, path: string): Result<string> {
  const tableId = snakeCase(entity.name);
  if (
    !TABLE_ID_RE.test(tableId) ||
    tableId.length > MAX_SCHEMA_IDENTIFIER_LENGTH
  ) {
    return err(
      new OntologyCodecError(
        "INVALID_IDENTIFIER",
        `${path}.name`,
        `entity name "${safeEcho(entity.name)}" does not map to a valid SQL table identifier`,
      ),
    );
  }
  return ok(tableId);
}

/**
 * Derive the physical column set of a table exactly as the PostgreSQL target
 * emitter renders it: `id`, the reserved system columns (`tenant_id`,
 * `source_system`, `source_record_id`, `source_location`), every declared
 * property, and one `<other_table>_id` foreign-key column per
 * many_to_one / one_to_one / one_to_many link touching the entity.
 */
function physicalColumns(
  entity: OntologyEntity,
  links: readonly OntologyLink[],
  tableId: string,
  path: string,
): Result<readonly string[]> {
  const columns = new Set<string>([
    "id",
    ...RESERVED_COLUMNS,
    ...Object.keys(entity.properties),
  ]);
  for (const declared of Object.keys(entity.properties)) {
    if (declared !== "id" && RESERVED_COLUMNS.has(declared)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          `${path}.properties.${declared}`,
          `property "${declared}" of entity "${safeEcho(entity.name)}" collides with the reserved system column "${declared}"`,
        ),
      );
    }
  }
  for (const link of links) {
    const isFrom = link.from === entity.name;
    const isTo = link.to === entity.name;
    let fkColumn: string | undefined;
    if (isFrom && isCrossToOne(link.cardinality)) {
      fkColumn = `${snakeCase(link.to)}_id`;
    } else if (isTo && link.cardinality === "one_to_many") {
      fkColumn = `${snakeCase(link.from)}_id`;
    }
    if (fkColumn === undefined) continue;
    if (columns.has(fkColumn)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          `${path}.links.${link.name}`,
          `generated foreign-key column "${fkColumn}" on table "${tableId}" collides with an existing column`,
        ),
      );
    }
    columns.add(fkColumn);
  }
  return ok([...columns].sort(compareCodePoint));
}

function isCrossToOne(cardinality: OntologyCardinality): boolean {
  return cardinality === "many_to_one" || cardinality === "one_to_one";
}

/**
 * Schema-qualified single-pass replay of the compiled RLS statements.
 *
 * ONLY the relation identifier is qualified: the `<tableId>` operand of each
 * `ALTER TABLE` statement and the `ON <tableId>` target of each
 * `CREATE POLICY` statement. Quoted tokens elsewhere — most importantly the
 * policy NAME, which is `<tableId><suffix>` and can therefore collide with
 * ANOTHER entity's table identifier — are never rewritten.
 */
function qualifyRlsSql(
  rlsSql: string,
  branchSchema: string,
  tableIds: ReadonlySet<string>,
): string {
  return (
    rlsSql
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("--"))
      // A branch holds entity tables only: statements for any other table are
      // left out, so nothing here is applied to "public".
      .filter((line) => {
        const table = line.match(
          /^(?:ALTER TABLE|CREATE POLICY "[^"]*" ON) "([A-Za-z_][A-Za-z0-9_]*)"/,
        );
        return table === null || tableIds.has(table[1]);
      })
      .map((line) => {
        const alter = line.match(/^ALTER TABLE "([A-Za-z_][A-Za-z0-9_]*)"/);
        if (alter !== null && tableIds.has(alter[1])) {
          return line.replace(
            `ALTER TABLE "${alter[1]}"`,
            `ALTER TABLE "${branchSchema}"."${alter[1]}"`,
          );
        }
        const policy = line.match(
          /^CREATE POLICY "[^"]*" ON "([A-Za-z_][A-Za-z0-9_]*)"/,
        );
        if (policy !== null && tableIds.has(policy[1])) {
          return line.replace(
            ` ON "${policy[1]}"`,
            ` ON "${branchSchema}"."${policy[1]}"`,
          );
        }
        return line;
      })
      .join("\n")
  );
}

/** Deterministic `CREATE SCHEMA` + per-entity `CREATE TABLE ... LIKE`. */
function createBranchSchemaSql(
  branchSchema: string,
  plans: readonly EntityTablePlan[],
): string {
  const lines: string[] = [
    "-- GENERATED by @hexagen/ontology ProposalBranch — do not edit.",
    `CREATE SCHEMA "${branchSchema}";`,
  ];
  for (const plan of plans) {
    lines.push(
      `CREATE TABLE "${branchSchema}"."${plan.tableId}" (LIKE "public"."${plan.tableId}" INCLUDING ALL);`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Deterministic merge + drop template for the merged (target) tables. */
function mergeBranchSql(
  branchSchema: string,
  merged: readonly {
    readonly tableId: string;
    readonly pkColumns: readonly string[];
    readonly updateColumns: readonly string[];
  }[],
  tenantClaim: string,
): string {
  const tenantSetting = `NULLIF(current_setting('${tenantClaim}', true), '')::uuid`;
  const lines: string[] = [
    "-- GENERATED by @hexagen/ontology ProposalBranch — do not edit.",
    "BEGIN;",
  ];
  for (const plan of merged) {
    const publicTable = `"public"."${plan.tableId}"`;
    const branchTable = `"${branchSchema}"."${plan.tableId}"`;
    const conflictTarget = [
      '"tenant_id"',
      ...plan.pkColumns.map((column) => `"${column}"`),
    ].join(", ");
    const setList = plan.updateColumns
      .map((column) => `"${column}"`)
      .join(", ");
    const excludedList = plan.updateColumns
      .map((column) => `EXCLUDED."${column}"`)
      .join(", ");
    const pkParity = plan.pkColumns
      .map((column) => `      AND proposed."${column}" = main."${column}"`)
      .join("\n");
    lines.push(
      "",
      `DO $$`,
      "BEGIN",
      `  IF EXISTS (`,
      `    SELECT 1 FROM ${branchTable} AS proposed`,
      `    WHERE proposed."tenant_id" IS DISTINCT FROM ${tenantSetting}`,
      `  ) THEN`,
      `    RAISE EXCEPTION 'tenant mismatch in ${branchSchema}.${plan.tableId}: every branch row must carry the ${tenantClaim} tenant claim; merge aborted';`,
      `  END IF;`,
      `END`,
      `$$;`,
      `INSERT INTO ${publicTable} AS main`,
      `SELECT * FROM ${branchTable} AS proposed`,
      `WHERE proposed."tenant_id" = ${tenantSetting}`,
      `ON CONFLICT (${conflictTarget}) DO UPDATE SET`,
      `  (${setList}) = (${excludedList})`,
      `WHERE main."tenant_id" = EXCLUDED."tenant_id";`,
      `DELETE FROM ${publicTable} AS main`,
      `WHERE main."tenant_id" = ${tenantSetting}`,
      `  AND NOT EXISTS (`,
      `    SELECT 1 FROM ${branchTable} AS proposed`,
      `    WHERE proposed."tenant_id" = main."tenant_id"`,
      pkParity,
      `  );`,
    );
  }
  lines.push("COMMIT;", `DROP SCHEMA "${branchSchema}" CASCADE;`);
  return `${lines.join("\n")}\n`;
}

/**
 * Compile the branch-per-proposal descriptor and its deterministic
 * PostgreSQL DDL/SQL templates for one kinetic action. Pure and
 * environment-agnostic: no I/O, no ambient clock, deterministic output, and
 * a typed refusal for every hostile or malformed input.
 */
export function compileProposalBranch(
  doc: Validated<OntologyDocument>,
  proposalId: unknown,
  kineticActionName: unknown,
  options: ProposalBranchOptions,
): Result<ProposalBranchDescriptor> {
  const opts = validateOptions(options, "compileProposalBranch.options", true);
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;
  const optionGate = gateOptions(
    options,
    "compileProposalBranch.options",
    isProxy,
  );
  if (!optionGate.success) return optionGate;
  const clockResult = buildBranchClock(opts.value.now);
  if (!clockResult.success) return clockResult;
  const clock = clockResult.value;
  const budgetStart = checkBranchBudget(clock, "compileProposalBranch");
  if (!budgetStart.success) return budgetStart;

  // --- validated document gate (brand + Proxy, accessors never invoked) ---
  if (!isValidated(doc)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "doc",
        "the document lacks the validated AST brand (a raw OntologyDocument is refused)",
      ),
    );
  }
  const docGate = proxyGate(doc, "doc", isProxy);
  if (docGate) return err(docGate);

  // --- proposal identifier ------------------------------------------------
  const proposal = readProposalId(proposalId);
  if (!proposal.success) return proposal;
  const branchSchema = `${BRANCH_SCHEMA_PREFIX}${proposal.value}`;

  // --- kinetic action + target entity resolution ---------------------------
  const actionName = readIdentifier(
    kineticActionName,
    "kineticActionName",
    isProxy,
  );
  if (!actionName.success) return actionName;

  // --- RLS parity FIRST: the full hostile-input walk over the WHOLE tree ---
  // `markValidated` freezes only the wrapper, never the AST itself, so a
  // caller can mutate a validated document to carry an accessor anywhere
  // below `value`. `compilePostgresRlsPolicies` walks every node before any
  // reflection, so it MUST run before any nested AST read here — a mutated
  // validated AST is refused with HOSTILE_INPUT instead of having an
  // accessor invoked (or thrown from) mid-resolution.
  const budgetRls = checkBranchBudget(clock, "compileProposalBranch.rls");
  if (!budgetRls.success) return budgetRls;
  const rls = compilePostgresRlsPolicies(doc, { isProxy });
  if (!rls.success) return rls;

  // Canonical, hostile-walked AST view used for resolution and planning.
  const normalized = normalizeOntologyAst(doc);
  const valueRead = readOwnDataProperty(
    normalized,
    "value",
    "doc.value",
    isProxy,
  );
  if (!valueRead.success) return valueRead;
  const ast = valueRead.value as OntologyDocument;

  // Tenant claim derived from the validated document (parity with
  // `compilePostgresRlsPolicies`), reused by every merge predicate and
  // tenant-parity check below.
  const tenantClaim = readTenantClaim(ast, isProxy);
  if (!tenantClaim.success) return tenantClaim;

  const action = ast.kinetic_actions.find((a) => a.name === actionName.value);
  if (action === undefined) {
    return err(
      new OntologyCodecError(
        "UNKNOWN_ENTITY",
        "kineticActionName",
        `kinetic_actions does not declare the kinetic action "${safeEcho(actionName.value)}"`,
      ),
    );
  }
  const target = ast.entities.find((e) => e.name === action.target);
  if (target === undefined) {
    return err(
      new OntologyCodecError(
        "UNKNOWN_ENTITY",
        "kineticActionName.target",
        `kinetic action "${safeEcho(actionName.value)}" targets the undeclared entity "${safeEcho(action.target)}"`,
      ),
    );
  }
  if (target.identity_keys.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `entities.${target.name}.identity_keys`,
        `entity "${safeEcho(target.name)}" declares no identity keys; its rows cannot be primary-key keyed for the merge`,
      ),
    );
  }

  // --- per-entity branch table plans ---------------------------------------
  const seenTables = new Set<string>();
  const plans: EntityTablePlan[] = [];
  for (const entity of ast.entities) {
    const tableIdResult = snakeTableId(entity, `entities.${entity.name}`);
    if (!tableIdResult.success) return tableIdResult;
    const tableId = tableIdResult.value;
    // Policy-name parity with PostgresRlsPolicies: the tenant and role
    // policy names replayed onto the branch must stay within 63 bytes.
    if (
      tableId.length + POLICY_TENANT_SUFFIX.length >
        MAX_SCHEMA_IDENTIFIER_LENGTH ||
      tableId.length + POLICY_ROLE_SUFFIX.length > MAX_SCHEMA_IDENTIFIER_LENGTH
    ) {
      return err(
        new OntologyCodecError(
          "INVALID_IDENTIFIER",
          `entities.${entity.name}.name`,
          `entity name "${safeEcho(entity.name)}" produces a policy name exceeding the 63-byte SQL identifier limit`,
        ),
      );
    }
    if (seenTables.has(tableId)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          `entities.${entity.name}.name`,
          `entity "${safeEcho(entity.name)}" collides with an already-planned branch table identifier "${tableId}"`,
        ),
      );
    }
    seenTables.add(tableId);
    plans.push({
      entity,
      tableId,
      pkColumns: [...entity.identity_keys],
    });
  }
  plans.sort((a, b) => compareCodePoint(a.tableId, b.tableId));

  const rlsSql = `-- GENERATED by @hexagen/ontology ProposalBranch — do not edit.\n-- RLS parity: schema-qualified replay of compilePostgresRlsPolicies for "${branchSchema}".\n${qualifyRlsSql(rls.value, branchSchema, seenTables)}\n`;

  // --- merged-table merge plans (the kinetic target entity only) -----------
  const mergedPlans: {
    readonly tableId: string;
    readonly pkColumns: readonly string[];
    readonly updateColumns: readonly string[];
  }[] = [];
  for (const plan of plans) {
    if (plan.entity !== target) continue;
    const columns = physicalColumns(
      plan.entity,
      ast.links,
      plan.tableId,
      `entities.${plan.entity.name}`,
    );
    if (!columns.success) return columns;
    const pkSet = new Set(plan.pkColumns);
    const updateColumns = columns.value.filter(
      (column) => !pkSet.has(column) && column !== "tenant_id",
    );
    mergedPlans.push({
      tableId: plan.tableId,
      pkColumns: plan.pkColumns,
      updateColumns,
    });
  }

  const descriptor: ProposalBranchDescriptor = {
    schema_version: "1.0",
    proposal_id: proposal.value,
    branch_schema: branchSchema,
    kinetic_action: actionName.value,
    target_entity: target.name,
    target_table: plans.find((plan) => plan.entity === target)?.tableId ?? "",
    tables: plans.map((plan) => ({
      entity: plan.entity.name,
      table: plan.tableId,
      primary_key_columns: plan.pkColumns,
      merged: plan.entity === target,
    })),
    create_branch_schema_sql: createBranchSchemaSql(branchSchema, plans),
    rls_sql: rlsSql,
    merge_branch_sql: mergeBranchSql(
      branchSchema,
      mergedPlans,
      tenantClaim.value,
    ),
    discard_branch_sql: `-- GENERATED by @hexagen/ontology ProposalBranch — do not edit.\nDROP SCHEMA IF EXISTS "${branchSchema}" CASCADE;\n`,
  };

  const budgetEnd = checkBranchBudget(clock, "compileProposalBranch");
  if (!budgetEnd.success) return budgetEnd;
  return ok(descriptor);
}

// ---------------------------------------------------------------------------
// diffProposalRows
// ---------------------------------------------------------------------------

/**
 * Canonical cell form: hostile leaves are refused, containers are bounded,
 * and `undefined` own values are treated as absent columns (never echoed).
 */
function canonicalizeCell(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  counter: NodeCounter,
  depth: number,
): Result<ProposalCell> {
  if (depth > MAX_SERIALIZE_DEPTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `cell depth exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
      ),
    );
  }
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  if (raw === null) return ok(null);
  if (typeof raw === "string") {
    if (raw.length > MAX_STRING_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `string cell at ${path} has ${raw.length} characters, exceeding MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
        ),
      );
    }
    return ok(raw);
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return err(
        new OntologyCodecError(
          "INVALID_VALUE_TYPE",
          path,
          `number cell at ${path} is not finite (NaN and Infinity are refused)`,
        ),
      );
    }
    return ok(raw);
  }
  if (typeof raw === "boolean") return ok(raw);
  if (typeof raw === "object") {
    const counted = countNode(counter, path, "row cell");
    if (!counted.success) return counted;
    if (Array.isArray(raw)) {
      const items = readDenseArray(raw, MAX_BRANCH_COLUMNS, path, isProxy);
      if (!items.success) return items;
      const out: ProposalCell[] = [];
      for (let i = 0; i < items.value.length; i++) {
        const item = canonicalizeCell(
          items.value[i],
          `${path}[${i}]`,
          isProxy,
          counter,
          depth + 1,
        );
        if (!item.success) return item;
        out.push(item.value);
      }
      return ok(out);
    }
    const plain = readPlainObject(raw, MAX_BRANCH_COLUMNS, path, isProxy);
    if (!plain.success) return plain;
    const record: Record<string, ProposalCell> = {};
    for (const key of plain.value.keys) {
      const rawValue = plain.value.record[key];
      if (rawValue === undefined) continue;
      const cell = canonicalizeCell(
        rawValue,
        `${path}.${key}`,
        isProxy,
        counter,
        depth + 1,
      );
      if (!cell.success) return cell;
      record[key] = cell.value;
    }
    return ok(record);
  }
  return err(
    new OntologyCodecError(
      "INVALID_VALUE_TYPE",
      path,
      `unsupported cell value (${safeEcho(typeof raw)}) at ${path}`,
    ),
  );
}

type RowCells = Readonly<Record<string, ProposalCell>>;

/** Canonicalize one untrusted row object into a fresh, plain record. */
function canonicalizeRow(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  counter: NodeCounter,
): Result<RowCells> {
  const counted = countNode(counter, path, "row set");
  if (!counted.success) return counted;
  const plain = readPlainObject(raw, MAX_BRANCH_COLUMNS, path, isProxy);
  if (!plain.success) return plain;
  const record: Record<string, ProposalCell> = {};
  for (const key of plain.value.keys) {
    const rawValue = plain.value.record[key];
    if (rawValue === undefined) continue;
    const cell = canonicalizeCell(
      rawValue,
      `${path}.${key}`,
      isProxy,
      counter,
      0,
    );
    if (!cell.success) return cell;
    record[key] = cell.value;
  }
  return ok(record);
}

/** Deep structural equality over canonical cells (order-insensitive keys). */
function cellsEqual(a: ProposalCell, b: ProposalCell): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false; // scalars: === already decided
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => cellsEqual(item, b[i] as ProposalCell));
  }
  if (Array.isArray(b)) return false;
  const aRecord = a as Readonly<Record<string, ProposalCell>>;
  const bRecord = b as Readonly<Record<string, ProposalCell>>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bRecord, key) &&
      cellsEqual(aRecord[key], bRecord[key]),
  );
}

/** Deterministic comparison between two primary-key cell values. */
function comparePkCells(a: ProposalCell, b: ProposalCell): number {
  if (typeof a === "string" && typeof b === "string") {
    return compareCodePoint(a, b);
  }
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : a ? 1 : -1;
  }
  // Deterministic cross-type order: boolean < number < string.
  const rank = (value: ProposalCell): number =>
    typeof value === "boolean" ? 0 : typeof value === "number" ? 1 : 2;
  return rank(a) - rank(b);
}

function comparePkTuples(
  a: readonly ProposalCell[],
  b: readonly ProposalCell[],
): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const ordered = comparePkCells(a[i], b[i]);
    if (ordered !== 0) return ordered;
  }
  return a.length - b.length;
}

/** Injective, deterministic string key for a primary-key tuple. */
function pkTupleKey(values: readonly ProposalCell[]): string {
  return JSON.stringify(values);
}

/** Extract and validate the primary-key tuple of one canonical row. */
function primaryKeyTuple(
  row: RowCells,
  rowPath: string,
  pkColumns: readonly string[],
): Result<readonly ProposalCell[]> {
  const values: ProposalCell[] = [];
  for (const column of pkColumns) {
    if (!Object.prototype.hasOwnProperty.call(row, column)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${rowPath}.${column}`,
          `row at ${rowPath} is missing the primary-key field "${column}"`,
        ),
      );
    }
    const value = row[column];
    const scalar =
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean";
    if (!scalar) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${rowPath}.${column}`,
          `primary-key field "${column}" at ${rowPath} is not a string, finite number, or boolean`,
        ),
      );
    }
    values.push(value);
  }
  return ok(values);
}

/** Index one canonical row set by primary-key tuple (duplicates refused). */
function indexRows(
  rows: readonly RowCells[],
  rowPaths: readonly string[],
  pkColumns: readonly string[],
  path: string,
): Result<
  Map<
    string,
    { readonly cells: RowCells; readonly key: readonly ProposalCell[] }
  >
> {
  const index = new Map<
    string,
    { readonly cells: RowCells; readonly key: readonly ProposalCell[] }
  >();
  for (let i = 0; i < rows.length; i++) {
    const tuple = primaryKeyTuple(rows[i], rowPaths[i], pkColumns);
    if (!tuple.success) return tuple;
    const key = pkTupleKey(tuple.value);
    if (index.has(key)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          `${path}[${i}]`,
          `duplicate primary-key tuple at ${path}[${i}]: the same primary key appears twice in one row set`,
        ),
      );
    }
    index.set(key, { cells: rows[i], key: tuple.value });
  }
  return ok(index);
}

function diffRowSet(
  beforeRows: unknown,
  afterRows: unknown,
  pkColumns: readonly string[],
  isProxy: IsProxyDetector,
  clock: BranchClock | undefined,
  counter: NodeCounter,
): Result<ProposalRowDiff> {
  // --- before / after row sets (dense, bounded, plain rows) ---------------
  const beforeList = readDenseArray(
    beforeRows,
    MAX_BRANCH_ROWS,
    "beforeRows",
    isProxy,
  );
  if (!beforeList.success) return beforeList;
  const afterList = readDenseArray(
    afterRows,
    MAX_BRANCH_ROWS,
    "afterRows",
    isProxy,
  );
  if (!afterList.success) return afterList;
  const beforeCells: RowCells[] = [];
  const beforePaths: string[] = [];
  for (let i = 0; i < beforeList.value.length; i++) {
    const row = canonicalizeRow(
      beforeList.value[i],
      `beforeRows[${i}]`,
      isProxy,
      counter,
    );
    if (!row.success) return row;
    beforeCells.push(row.value);
    beforePaths.push(`beforeRows[${i}]`);
  }
  const afterCells: RowCells[] = [];
  const afterPaths: string[] = [];
  for (let i = 0; i < afterList.value.length; i++) {
    const row = canonicalizeRow(
      afterList.value[i],
      `afterRows[${i}]`,
      isProxy,
      counter,
    );
    if (!row.success) return row;
    afterCells.push(row.value);
    afterPaths.push(`afterRows[${i}]`);
  }
  const budgetRows = checkBranchBudget(clock, "diffProposalRows.rows");
  if (!budgetRows.success) return budgetRows;

  // --- primary-key indexing (duplicates refused per set) -------------------
  const beforeIndex = indexRows(
    beforeCells,
    beforePaths,
    pkColumns,
    "beforeRows",
  );
  if (!beforeIndex.success) return beforeIndex;
  const afterIndex = indexRows(afterCells, afterPaths, pkColumns, "afterRows");
  if (!afterIndex.success) return afterIndex;

  // --- deterministic diff --------------------------------------------------
  const inserted: ProposalRowDiffEntry[] = [];
  const updated: ProposalRowChange[] = [];
  const deleted: ProposalRowDiffEntry[] = [];
  let unchanged = 0;
  for (const [key, after] of afterIndex.value) {
    const before = beforeIndex.value.get(key);
    if (before === undefined) {
      inserted.push({ key: after.key, after: after.cells });
      continue;
    }
    const columnNames = new Set<string>([
      ...Object.keys(before.cells),
      ...Object.keys(after.cells),
    ]);
    const changes: ProposalColumnChange[] = [];
    for (const column of [...columnNames].sort(compareCodePoint)) {
      const beforeHas = Object.prototype.hasOwnProperty.call(
        before.cells,
        column,
      );
      const afterHas = Object.prototype.hasOwnProperty.call(
        after.cells,
        column,
      );
      const beforeValue = before.cells[column];
      const afterValue = after.cells[column];
      if (
        beforeHas &&
        afterHas &&
        cellsEqual(beforeValue as ProposalCell, afterValue as ProposalCell)
      ) {
        continue;
      }
      const change: ProposalColumnChange = {
        column,
        ...(beforeHas ? { before: beforeValue as ProposalCell } : {}),
        ...(afterHas ? { after: afterValue as ProposalCell } : {}),
      };
      changes.push(change);
    }
    if (changes.length === 0) {
      unchanged += 1;
      continue;
    }
    updated.push({ key: after.key, changes });
  }
  for (const [key, before] of beforeIndex.value) {
    if (!afterIndex.value.has(key)) {
      deleted.push({ key: before.key, before: before.cells });
    }
  }
  inserted.sort((a, b) => comparePkTuples(a.key, b.key));
  updated.sort((a, b) => comparePkTuples(a.key, b.key));
  deleted.sort((a, b) => comparePkTuples(a.key, b.key));
  return ok({ inserted, updated, deleted, unchanged_count: unchanged });
}

/**
 * Diff two untrusted row images keyed by a composite primary key. Pure,
 * deterministic, and never mutating: the inputs are read through own
 * property descriptors, every reported value is echoed only from
 * `beforeRows` / `afterRows`, and every failure path returns a typed
 * `err(OntologyCodecError)`.
 */
export function diffProposalRows(
  beforeRows: unknown,
  afterRows: unknown,
  primaryKeyColumns: unknown,
  options: ProposalBranchOptions,
): Result<ProposalRowDiff> {
  const opts = validateOptions(options, "diffProposalRows.options", true);
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;
  const optionGate = gateOptions(options, "diffProposalRows.options", isProxy);
  if (!optionGate.success) return optionGate;
  const clockResult = buildBranchClock(opts.value.now);
  if (!clockResult.success) return clockResult;
  const clock = clockResult.value;
  const budgetStart = checkBranchBudget(clock, "diffProposalRows");
  if (!budgetStart.success) return budgetStart;

  // --- primary-key columns (dense, non-empty, identifiers) -----------------
  const pkList = readDenseArray(
    primaryKeyColumns,
    MAX_IDENTITY_KEYS,
    "primaryKeyColumns",
    isProxy,
  );
  if (!pkList.success) return pkList;
  if (pkList.value.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "primaryKeyColumns",
        "primaryKeyColumns must declare at least one primary-key column",
      ),
    );
  }
  const pkColumns: string[] = [];
  const seenPkColumns = new Set<string>();
  for (let i = 0; i < pkList.value.length; i++) {
    const column = readIdentifier(
      pkList.value[i],
      `primaryKeyColumns[${i}]`,
      isProxy,
    );
    if (!column.success) return column;
    if (seenPkColumns.has(column.value)) {
      return err(
        new OntologyCodecError(
          "DUPLICATE_NAME",
          `primaryKeyColumns[${i}]`,
          `duplicate primary-key column "${column.value}" in primaryKeyColumns`,
        ),
      );
    }
    seenPkColumns.add(column.value);
    pkColumns.push(column.value);
  }

  const counter: NodeCounter = { count: 0 };
  const diff = diffRowSet(
    beforeRows,
    afterRows,
    pkColumns,
    isProxy,
    clock,
    counter,
  );
  if (!diff.success) return diff;
  const budgetEnd = checkBranchBudget(clock, "diffProposalRows");
  if (!budgetEnd.success) return budgetEnd;
  return ok(diff.value);
}

// ---------------------------------------------------------------------------
// Deterministic serialisation
// ---------------------------------------------------------------------------

/**
 * Hard cap on the length of one generated SQL template. The SQL statements
 * are generated and deterministic, but a caller-supplied descriptor is still
 * untrusted, so every echoed string is bounded before serialization.
 */
const MAX_BRANCH_SQL_LENGTH = 16_384;

/** Hard cap on the number of planned tables accepted in a descriptor. */
const MAX_BRANCH_TABLES = 1_024;

/** Read a bounded, non-empty SQL template string (untrusted caller input). */
function readBoundedSql(raw: unknown, path: string): Result<string> {
  if (typeof raw !== "string" || raw.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a non-empty SQL template string at ${path}, got ${
          raw === null ? "null" : typeof raw
        }`,
      ),
    );
  }
  if (raw.length > MAX_BRANCH_SQL_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `SQL template at ${path} has ${raw.length} characters, exceeding the bound ${MAX_BRANCH_SQL_LENGTH}`,
      ),
    );
  }
  return ok(raw);
}

/** Read one planned branch table entry (untrusted caller input). */
function readTablePlan(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<ProposalBranchTablePlan> {
  const plain = readPlainObject(raw, 4, path, isProxy);
  if (!plain.success) return plain;
  const entity = readIdentifier(
    plain.value.record.entity,
    `${path}.entity`,
    isProxy,
  );
  if (!entity.success) return entity;
  const table = readIdentifier(
    plain.value.record.table,
    `${path}.table`,
    isProxy,
  );
  if (!table.success) return table;
  const pk = readDenseArray(
    plain.value.record.primary_key_columns,
    MAX_IDENTITY_KEYS,
    `${path}.primary_key_columns`,
    isProxy,
  );
  if (!pk.success) return pk;
  if (pk.value.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.primary_key_columns`,
        `table plan at ${path} declares no primary-key columns`,
      ),
    );
  }
  const columns: string[] = [];
  for (let i = 0; i < pk.value.length; i++) {
    const column = readIdentifier(
      pk.value[i],
      `${path}.primary_key_columns[${i}]`,
      isProxy,
    );
    if (!column.success) return column;
    columns.push(column.value);
  }
  const merged = plain.value.record.merged;
  if (typeof merged !== "boolean") {
    return err(
      new OntologyCodecError(
        "INVALID_VALUE_TYPE",
        `${path}.merged`,
        `expected a boolean "merged" flag at ${path}.merged, got ${safeEcho(
          typeof merged,
        )}`,
      ),
    );
  }
  return ok({
    entity: entity.value,
    table: table.value,
    primary_key_columns: columns,
    merged,
  });
}

/**
 * Validate an untrusted descriptor into a canonical, freshly-built copy.
 * Every read goes through own-property descriptors: accessors are refused
 * without being invoked, Proxies are refused, prototype-polluting keys are
 * rejected, and every string and array is bounded.
 */
function readBranchDescriptor(
  descriptor: unknown,
  isProxy: IsProxyDetector,
): Result<ProposalBranchDescriptor> {
  const gate = proxyGate(descriptor, "descriptor", isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(descriptor, 11, "descriptor", isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;

  if (record.schema_version !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "descriptor.schema_version",
        `expected schema_version "1.0", got ${safeEcho(record.schema_version)}`,
      ),
    );
  }
  const proposalId = readProposalId(record.proposal_id);
  if (!proposalId.success) return proposalId;
  const expectedSchema = `${BRANCH_SCHEMA_PREFIX}${proposalId.value}`;
  const branchSchema = readIdentifier(
    record.branch_schema,
    "descriptor.branch_schema",
    isProxy,
  );
  if (!branchSchema.success) return branchSchema;
  if (branchSchema.value !== expectedSchema) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "descriptor.branch_schema",
        `branch_schema "${safeEcho(branchSchema.value)}" does not match the derived branch schema "${expectedSchema}"`,
      ),
    );
  }
  const kineticAction = readIdentifier(
    record.kinetic_action,
    "descriptor.kinetic_action",
    isProxy,
  );
  if (!kineticAction.success) return kineticAction;
  const targetEntity = readIdentifier(
    record.target_entity,
    "descriptor.target_entity",
    isProxy,
  );
  if (!targetEntity.success) return targetEntity;
  const targetTable = readIdentifier(
    record.target_table,
    "descriptor.target_table",
    isProxy,
  );
  if (!targetTable.success) return targetTable;
  const tables = readDenseArray(
    record.tables,
    MAX_BRANCH_TABLES,
    "descriptor.tables",
    isProxy,
  );
  if (!tables.success) return tables;
  const tablePlans: ProposalBranchTablePlan[] = [];
  for (let i = 0; i < tables.value.length; i++) {
    const plan = readTablePlan(
      tables.value[i],
      `descriptor.tables[${i}]`,
      isProxy,
    );
    if (!plan.success) return plan;
    tablePlans.push(plan.value);
  }
  const createSql = readBoundedSql(
    record.create_branch_schema_sql,
    "descriptor.create_branch_schema_sql",
  );
  if (!createSql.success) return createSql;
  const rlsSql = readBoundedSql(record.rls_sql, "descriptor.rls_sql");
  if (!rlsSql.success) return rlsSql;
  const mergeSql = readBoundedSql(
    record.merge_branch_sql,
    "descriptor.merge_branch_sql",
  );
  if (!mergeSql.success) return mergeSql;
  const discardSql = readBoundedSql(
    record.discard_branch_sql,
    "descriptor.discard_branch_sql",
  );
  if (!discardSql.success) return discardSql;

  return ok({
    schema_version: "1.0",
    proposal_id: proposalId.value,
    branch_schema: branchSchema.value,
    kinetic_action: kineticAction.value,
    target_entity: targetEntity.value,
    target_table: targetTable.value,
    tables: tablePlans.sort((a, b) => compareCodePoint(a.table, b.table)),
    create_branch_schema_sql: createSql.value,
    rls_sql: rlsSql.value,
    merge_branch_sql: mergeSql.value,
    discard_branch_sql: discardSql.value,
  });
}

/**
 * Serialize a branch descriptor as byte-stable, key-sorted JSON: every array
 * is re-sorted with `compareCodePoint` before `serializeBriefJson`, so the
 * output never depends on the caller's construction order.
 *
 * The descriptor is UNTRUSTED caller input: it is validated through
 * own-property descriptor reads (accessors and Proxies refused without
 * invocation, prototype-polluting keys rejected, sizes bounded) and any
 * refusal is returned as `err(OntologyCodecError)` — never thrown.
 */
export function serializeProposalBranchDescriptor(
  descriptor: unknown,
  isProxy: IsProxyDetector,
): Result<string> {
  const read = readBranchDescriptor(descriptor, isProxy);
  if (!read.success) return read;
  return ok(serializeBriefJson(read.value));
}

/** Read one primary-key cell of a diff entry (scalar cells only). */
function readPkCell(raw: unknown, path: string): Result<ProposalCell> {
  if (
    typeof raw === "string" ||
    (typeof raw === "number" && Number.isFinite(raw)) ||
    typeof raw === "boolean"
  ) {
    if (typeof raw === "string" && raw.length > MAX_STRING_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `primary-key cell at ${path} has ${raw.length} characters, exceeding MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
        ),
      );
    }
    return ok(raw as ProposalCell);
  }
  return err(
    new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `primary-key cell at ${path} is not a string, finite number, or boolean`,
    ),
  );
}

/** Read one diff entry (inserted/deleted row). */
function readDiffEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  counter: NodeCounter,
  kind: "inserted" | "deleted",
): Result<ProposalRowDiffEntry> {
  const plain = readPlainObject(raw, 2, path, isProxy);
  if (!plain.success) return plain;
  const key = readDenseArray(
    plain.value.record.key,
    MAX_IDENTITY_KEYS,
    `${path}.key`,
    isProxy,
  );
  if (!key.success) return key;
  if (key.value.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.key`,
        `diff entry at ${path} carries an empty primary-key tuple`,
      ),
    );
  }
  const tuple: ProposalCell[] = [];
  for (let i = 0; i < key.value.length; i++) {
    const cell = readPkCell(key.value[i], `${path}.key[${i}]`);
    if (!cell.success) return cell;
    tuple.push(cell.value);
  }
  const imageKey = kind === "inserted" ? "after" : "before";
  const row = canonicalizeRow(
    plain.value.record[imageKey],
    `${path}.${imageKey}`,
    isProxy,
    counter,
  );
  if (!row.success) return row;
  return ok(
    kind === "inserted"
      ? { key: tuple, after: row.value }
      : { key: tuple, before: row.value },
  );
}

/** Read one updated-row entry with column-level changes. */
function readRowChange(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  counter: NodeCounter,
): Result<ProposalRowChange> {
  const plain = readPlainObject(raw, 2, path, isProxy);
  if (!plain.success) return plain;
  const key = readDenseArray(
    plain.value.record.key,
    MAX_IDENTITY_KEYS,
    `${path}.key`,
    isProxy,
  );
  if (!key.success) return key;
  if (key.value.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.key`,
        `diff entry at ${path} carries an empty primary-key tuple`,
      ),
    );
  }
  const tuple: ProposalCell[] = [];
  for (let i = 0; i < key.value.length; i++) {
    const cell = readPkCell(key.value[i], `${path}.key[${i}]`);
    if (!cell.success) return cell;
    tuple.push(cell.value);
  }
  const changesRaw = readDenseArray(
    plain.value.record.changes,
    MAX_BRANCH_COLUMNS,
    `${path}.changes`,
    isProxy,
  );
  if (!changesRaw.success) return changesRaw;
  const changes: ProposalColumnChange[] = [];
  for (let i = 0; i < changesRaw.value.length; i++) {
    const changePath = `${path}.changes[${i}]`;
    const changePlain = readPlainObject(
      changesRaw.value[i],
      3,
      changePath,
      isProxy,
    );
    if (!changePlain.success) return changePlain;
    const column = readIdentifier(
      changePlain.value.record.column,
      `${changePath}.column`,
      isProxy,
    );
    if (!column.success) return column;
    const change: {
      column: string;
      before?: ProposalCell;
      after?: ProposalCell;
    } = {
      column: column.value,
    };
    if (changePlain.value.record.before !== undefined) {
      const before = canonicalizeCell(
        changePlain.value.record.before,
        `${changePath}.before`,
        isProxy,
        counter,
        0,
      );
      if (!before.success) return before;
      change.before = before.value;
    }
    if (changePlain.value.record.after !== undefined) {
      const after = canonicalizeCell(
        changePlain.value.record.after,
        `${changePath}.after`,
        isProxy,
        counter,
        0,
      );
      if (!after.success) return after;
      change.after = after.value;
    }
    changes.push({
      column: change.column,
      ...(change.before !== undefined ? { before: change.before } : {}),
      ...(change.after !== undefined ? { after: change.after } : {}),
    });
  }
  return ok({
    key: tuple,
    changes: [...changes].sort((a, b) => compareCodePoint(a.column, b.column)),
  });
}

/**
 * Validate an untrusted row diff into a canonical, freshly-built copy with
 * every list re-sorted by primary-key tuple and column changes re-sorted by
 * column name. All reads go through own-property descriptors; accessors,
 * Proxies, prototype-polluting keys, non-finite numbers and unbounded values
 * are refused.
 */
function readRowDiff(
  diff: unknown,
  isProxy: IsProxyDetector,
): Result<ProposalRowDiff> {
  const gate = proxyGate(diff, "diff", isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(diff, 4, "diff", isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  const counter: NodeCounter = { count: 0 };

  const unchanged = record.unchanged_count;
  if (
    typeof unchanged !== "number" ||
    !Number.isInteger(unchanged) ||
    unchanged < 0 ||
    unchanged > MAX_BRANCH_ROWS
  ) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "diff.unchanged_count",
        `unchanged_count at diff.unchanged_count is not a non-negative integer within MAX_BRANCH_ROWS (${MAX_BRANCH_ROWS})`,
      ),
    );
  }

  const readList = <T>(
    key: "inserted" | "updated" | "deleted",
    readEntry: (raw: unknown, path: string) => Result<T>,
  ): Result<T[]> => {
    const list = readDenseArray(
      record[key],
      MAX_BRANCH_ROWS,
      `diff.${key}`,
      isProxy,
    );
    if (!list.success) return list;
    const out: T[] = [];
    for (let i = 0; i < list.value.length; i++) {
      const entry = readEntry(list.value[i], `diff.${key}[${i}]`);
      if (!entry.success) return entry;
      out.push(entry.value);
    }
    return ok(out);
  };

  const inserted = readList("inserted", (raw, path) =>
    readDiffEntry(raw, path, isProxy, counter, "inserted"),
  );
  if (!inserted.success) return inserted;
  const updated = readList("updated", (raw, path) =>
    readRowChange(raw, path, isProxy, counter),
  );
  if (!updated.success) return updated;
  const deleted = readList("deleted", (raw, path) =>
    readDiffEntry(raw, path, isProxy, counter, "deleted"),
  );
  if (!deleted.success) return deleted;

  inserted.value.sort((a, b) => comparePkTuples(a.key, b.key));
  updated.value.sort((a, b) => comparePkTuples(a.key, b.key));
  deleted.value.sort((a, b) => comparePkTuples(a.key, b.key));
  return ok({
    inserted: inserted.value,
    updated: updated.value,
    deleted: deleted.value,
    unchanged_count: unchanged,
  });
}

/**
 * Serialize a row diff as byte-stable, key-sorted JSON: every list is
 * re-sorted by primary-key tuple (deterministic regardless of input order)
 * and column changes are re-sorted by column name before
 * `serializeBriefJson`.
 *
 * The diff is UNTRUSTED caller input: it is validated through own-property
 * descriptor reads (accessors and Proxies refused without invocation,
 * prototype-polluting keys rejected, sizes and depth bounded) and any
 * refusal is returned as `err(OntologyCodecError)` — never thrown.
 */
export function serializeProposalRowDiff(
  diff: unknown,
  isProxy: IsProxyDetector,
): Result<string> {
  const read = readRowDiff(diff, isProxy);
  if (!read.success) return read;
  return ok(serializeBriefJson(read.value));
}
