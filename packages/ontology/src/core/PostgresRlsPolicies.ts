// packages/ontology/src/core/PostgresRlsPolicies.ts
//
// PostgreSQL row-level security emitter: turns a VALIDATED ontology AST into
// the policies of each table (a restrictive tenant isolation policy and a
// permissive role-read policy, link tables included), and renders them with
// ENABLE/FORCE RLS in two forms: the `rls.sql` file, which can run any number
// of times, and the compiled statements other outputs copy. Like the
// boundary codec it NEVER throws — every refusal is a typed
// `Result<..., OntologyCodecError>` — and it is fail-closed at the trust
// boundary: the injected `isProxy` detector gates EVERY object BEFORE any
// reflection (descriptor reads, Array.isArray, own-key enumeration).
//
// Determinism: all output ordering is code-point sorted (tables, roles) via
// `compareCodePoint`, so two input documents that differ only in key/array
// order emit byte-identical SQL.

import type {
  IsProxyDetector,
  OntologyDocument,
  Result,
  Validated,
} from "./OntologyAst.js";
import { OntologyCodecError, err, ok, validatedBrand } from "./OntologyAst.js";
import {
  MAX_ENTITIES,
  MAX_GROUPS_PER_ROLE,
  MAX_ROLES,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  normalizeOntologyAst,
  safeEcho,
} from "./OntologyCodec.js";
import { listLinkTables } from "./LinkTables.js";

/** Default JWT claim carrying the tenant identifier. */
export const DEFAULT_TENANT_CLAIM = "app.tenant_id";

/** Default JWT claim carrying the reader role. */
export const DEFAULT_ROLE_CLAIM = "app.role";

/** Options for `compilePostgresRlsPolicies` — `isProxy` is REQUIRED. */
export interface PostgresRlsPoliciesOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
}

/** One policy of a table, with the text of its conditions. */
export interface PostgresRlsPolicy {
  readonly name: string;
  readonly as: "restrictive" | "permissive";
  readonly for: "all" | "select";
  readonly using: string;
  readonly withCheck?: string;
  /** `using`, and `withCheck`, as PostgreSQL prints it back from its catalog. */
  readonly printed: string;
  /** The setting its condition reads; a condition that admits no role reads none. */
  readonly reads?: string;
}

/** A table and its policies, in the order they are created. */
export interface PostgresRlsTable {
  readonly tableId: string;
  readonly policies: readonly PostgresRlsPolicy[];
}

/** Safe SQL identifier: a letter, then letters/digits/underscores, ≤ 63 chars. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/**
 * Safe dotted JWT claim name: up to four dot-separated segments, each a
 * letter followed by letters/digits/underscores, ≤ 30 chars per segment and
 * ≤ 63 chars overall. Quotes, semicolons, whitespace and NUL can never match.
 */
const CLAIM_RE =
  /^[A-Za-z][A-Za-z0-9_]{0,30}(\.[A-Za-z][A-Za-z0-9_]{0,30}){0,3}$/;

const MAX_CLAIM_LENGTH = 63;
/** Fixed upper bound on the own keys of any single node in the hostile walk. */
const MAX_OWN_KEYS = 256;
export const POLICY_TENANT_SUFFIX = "_tenant_isolation";
const POLICY_ROLE_SUFFIX = "_role_read";

// ---------------------------------------------------------------------------
// Hostile-input walk (fail closed, BEFORE any reflection)
// ---------------------------------------------------------------------------

interface WalkState {
  nodes: number;
}

function isPlainish(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return (
    proto === Object.prototype || proto === Array.prototype || proto === null
  );
}

/**
 * Recursively gate EVERY object/function below `doc` with the injected
 * `isProxy` detector BEFORE any reflection on it, refusing non-plain
 * prototypes, accessors, prototype-polluting own keys, nested `null` nodes,
 * and unbounded trees. Throws `OntologyCodecError` (caught by
 * `planPostgresRlsPolicies`, never escapes).
 */
function assertNotHostile(
  value: unknown,
  path: string,
  isProxy: unknown,
  state: WalkState,
  depth: number,
): void {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return; // primitives are inert; a nested null node is refused by the caller
  }
  if (typeof isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "no proxy detector supplied; refusing the ontology tree",
    );
  }
  let refused: boolean;
  try {
    refused = isProxy(value) === true;
  } catch {
    refused = true; // a throwing detector is a refusal — fail closed
  }
  if (refused) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a Proxy at ${path}`,
    );
  }
  if (typeof value === "object" && !isPlainish(value)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `refusing a non-plain object at ${path}`,
    );
  }
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `RLS traversal exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `RLS traversal exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
    );
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(value);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while enumerating the own keys of ${path}`,
    );
  }
  if (keys.length > MAX_OWN_KEYS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `${keys.length} own keys exceed MAX_OWN_KEYS (${MAX_OWN_KEYS}) at ${path}`,
    );
  }
  for (const key of keys) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        path,
        `refusing prototype-polluting key "${safeEcho(key)}" at ${path}`,
      );
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" of ${path}`,
      );
    }
    if (!desc) continue;
    if ("get" in desc || "set" in desc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing accessor property "${safeEcho(key)}" at ${path} (getters are never invoked)`,
      );
    }
    const child = desc.value;
    if (child === null) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        `${path}.${key}`,
        `refusing a null node at ${path}.${key}`,
      );
    }
    if (typeof child === "object" || typeof child === "function") {
      assertNotHostile(child, `${path}.${key}`, isProxy, state, depth + 1);
    }
  }
}

/** Read one own DATA property through its descriptor; accessors are refused. */
function ownValue(container: object, key: string, path: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `${path} is missing the required field "${safeEcho(key)}"`,
    );
  }
  if ("get" in desc || "set" in desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `field "${safeEcho(key)}" of ${path} is an accessor (getters are never invoked)`,
    );
  }
  return desc.value;
}

/** Optional own-field read: `undefined` when the own key is absent. */
function optionalOwnValue(
  container: object,
  key: string,
  path: string,
): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `reflection threw while reading "${safeEcho(key)}" of ${path}`,
    );
  }
  if (!desc) return undefined;
  if ("get" in desc || "set" in desc) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `field "${safeEcho(key)}" of ${path} is an accessor (getters are never invoked)`,
    );
  }
  return desc.value;
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/** snake_case for SQL identifiers: `UserProfile` and `user_profile` collide. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------

interface RlsTablePlan {
  readonly tableId: string;
  readonly roles: readonly string[];
}

/**
 * Validate one claim name against the safe claim grammar.
 */
function checkClaim(claim: string, path: string): string {
  if (
    typeof claim !== "string" ||
    claim.length > MAX_CLAIM_LENGTH ||
    !CLAIM_RE.test(claim)
  ) {
    throw new OntologyCodecError(
      "INVALID_IDENTIFIER",
      path,
      `claim name "${safeEcho(claim)}" at ${path} is not a safe JWT claim name`,
    );
  }
  return claim;
}

/**
 * Validate a raw `access.roles` record read through OWN property
 * descriptors: plain prototype, string keys, dense string arrays with no
 * extra own keys, bounded per role and in total.
 */
function readRawRoles(
  access: object,
  path: string,
): Readonly<Record<string, readonly string[]>> {
  const rolesRaw = optionalOwnValue(access, "roles", `${path}.roles`);
  if (rolesRaw === undefined) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.roles`,
      `${path}.roles is missing the required field "roles"`,
    );
  }
  if (
    typeof rolesRaw !== "object" ||
    rolesRaw === null ||
    Array.isArray(rolesRaw)
  ) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.roles`,
      `expected a plain roles record at ${path}.roles`,
    );
  }
  if (!isPlainish(rolesRaw)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.roles`,
      `refusing a non-plain roles record at ${path}.roles`,
    );
  }
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(rolesRaw);
  } catch {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      `${path}.roles`,
      `reflection threw while enumerating the own keys of ${path}.roles`,
    );
  }
  if (keys.length > MAX_ROLES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      `${path}.roles`,
      `${keys.length} roles exceed MAX_ROLES (${MAX_ROLES})`,
    );
  }
  const roles: Record<string, readonly string[]> = {};
  for (const role of keys) {
    const rolePath = `${path}.roles.${safeEcho(role)}`;
    if (!IDENTIFIER_RE.test(role)) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        rolePath,
        `role name "${safeEcho(role)}" is not a safe identifier`,
      );
    }
    const groupsRaw = ownValue(rolesRaw, role, rolePath);
    if (!Array.isArray(groupsRaw)) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        rolePath,
        `expected a sensitivity-group array at ${rolePath}`,
      );
    }
    if (groupsRaw.length > MAX_GROUPS_PER_ROLE) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        rolePath,
        `role "${safeEcho(role)}" has ${groupsRaw.length} groups, exceeding MAX_GROUPS_PER_ROLE (${MAX_GROUPS_PER_ROLE})`,
      );
    }
    // Dense array with no extra own keys: every own key must be a canonical
    // index or "length" — sparse arrays and smuggled extras are refused.
    let ownKeys: string[];
    try {
      ownKeys = Object.getOwnPropertyNames(groupsRaw);
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        rolePath,
        `reflection threw while enumerating the own keys of ${rolePath}`,
      );
    }
    for (const key of ownKeys) {
      if (key === "length") continue;
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= groupsRaw.length) {
        throw new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          rolePath,
          `array at ${rolePath} carries the unexpected own key "${safeEcho(key)}"`,
        );
      }
    }
    const groups: string[] = [];
    for (let i = 0; i < groupsRaw.length; i++) {
      const group = ownValue(groupsRaw, String(i), `${rolePath}[${i}]`);
      if (typeof group !== "string") {
        throw new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${rolePath}[${i}]`,
          `sensitivity group at ${rolePath}[${i}] is not a string`,
        );
      }
      groups.push(group);
    }
    roles[role] = groups;
  }
  return roles;
}

/**
 * The tables of a validated ontology document, code-point sorted, each with
 * its policies: the one place their names, kinds and conditions are built.
 * Never throws and never emits partial SQL — every failure path
 * below returns a typed `err(OntologyCodecError)`:
 *
 * - missing/non-function `isProxy`, Proxy nodes, accessors, inherited
 *   getters, non-plain prototypes, prototype-polluting keys, null nodes,
 *   missing `validatedBrand`, malformed structure, non-array roles →
 *   `HOSTILE_INPUT` / `MALFORMED_ONTOLOGY` / `PROTOTYPE_POLLUTION`,
 * - exceeded budgets → `BOUNDS_EXCEEDED`,
 * - unsafe entity/role/claim names → `INVALID_IDENTIFIER`,
 * - colliding snake_case table identifiers → `DUPLICATE_NAME`,
 * - a sensitivity group no role can read → `UNREADABLE_SENSITIVITY_GROUP`.
 */
export function planPostgresRlsPolicies(
  doc: Validated<OntologyDocument>,
  options: PostgresRlsPoliciesOptions,
): Result<readonly PostgresRlsTable[], OntologyCodecError> {
  try {
    return ok(planRls(doc, options));
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `RLS compilation refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

function planRls(
  doc: Validated<OntologyDocument>,
  options: PostgresRlsPoliciesOptions,
): PostgresRlsTable[] {
  // 1. Fail-closed detector gate BEFORE anything else.
  if (typeof options?.isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "no proxy detector supplied; refusing to compile RLS policies",
    );
  }
  const isProxy = options.isProxy;

  // 2. Fail-closed Proxy / accessor / pollution / bounds gate over the WHOLE
  //    tree BEFORE any reflection.
  if (typeof doc !== "object" || doc === null) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "the validated wrapper is not an object",
    );
  }
  const state: WalkState = { nodes: 0 };
  assertNotHostile(doc, "ontology", isProxy, state, 0);

  // 3. Verify the validatedBrand symbol via its own-property descriptor.
  let brandDesc: PropertyDescriptor | undefined;
  try {
    brandDesc = Object.getOwnPropertyDescriptor(doc, validatedBrand);
  } catch {
    brandDesc = undefined;
  }
  if (
    !brandDesc ||
    "get" in brandDesc ||
    "set" in brandDesc ||
    brandDesc.value !== "OntologyAst"
  ) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "the document lacks the validated AST brand (a raw OntologyDocument is refused)",
    );
  }

  // 4. Unwrap via the descriptor and gate the raw AST structure through OWN
  //    property descriptors — an inherited getter is never invoked and an
  //    unexpected prototype is refused outright.
  const ast = ownValue(doc, "value", "ontology") as OntologyDocument;
  if (!ast || typeof ast !== "object" || !isPlainish(ast)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      "ontology",
      "the validated AST is not a plain object",
    );
  }
  const rawAccess = optionalOwnValue(ast, "access", "ontology.access");
  if (
    ownValue(ast, "schema_version", "ontology.schema_version") !== "1.0" ||
    typeof rawAccess !== "object" ||
    rawAccess === null ||
    !isPlainish(rawAccess) ||
    !Array.isArray(optionalOwnValue(ast, "entities", "ontology.entities"))
  ) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      "ontology",
      "the validated AST is missing required structural fields (access, entities) or has an invalid schema_version",
    );
  }
  readRawRoles(rawAccess, "ontology.access");

  // 5. Canonical normalisation (throws OntologyCodecError on bounds /
  //    hostile shapes; caught by planPostgresRlsPolicies).
  const normalized = normalizeOntologyAst(doc);
  const canonical = ownValue(
    normalized as unknown as object,
    "value",
    "ontology.normalized",
  ) as OntologyDocument;

  // 6. Size bounds on the canonical form.
  if (canonical.entities.length > MAX_ENTITIES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.entities",
      `document has ${canonical.entities.length} entities, exceeding MAX_ENTITIES (${MAX_ENTITIES})`,
    );
  }
  const roleNames = Object.keys(canonical.access.roles);
  if (roleNames.length > MAX_ROLES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.access.roles",
      `document has ${roleNames.length} roles, exceeding MAX_ROLES (${MAX_ROLES})`,
    );
  }

  // 7. Claim mapping: read through its own-property descriptor if present,
  //    defaulting to the built-in claims (the fixture omits claim_mapping).
  let tenantClaim = DEFAULT_TENANT_CLAIM;
  let roleClaim = DEFAULT_ROLE_CLAIM;
  const canonicalAccess = canonical.access as unknown as object;
  const claimMappingRaw = optionalOwnValue(
    canonicalAccess,
    "claim_mapping",
    "ontology.access.claim_mapping",
  );
  if (claimMappingRaw !== undefined) {
    if (
      typeof claimMappingRaw !== "object" ||
      claimMappingRaw === null ||
      Array.isArray(claimMappingRaw)
    ) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.access.claim_mapping",
        "expected a plain claim mapping object",
      );
    }
    const tenantRaw = ownValue(
      claimMappingRaw,
      "tenant_claim",
      "ontology.access.claim_mapping.tenant_claim",
    );
    const roleRaw = ownValue(
      claimMappingRaw,
      "role_claim",
      "ontology.access.claim_mapping.role_claim",
    );
    if (typeof tenantRaw !== "string" || typeof roleRaw !== "string") {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "ontology.access.claim_mapping",
        "claim mapping fields must be strings",
      );
    }
    tenantClaim = checkClaim(
      tenantRaw,
      "ontology.access.claim_mapping.tenant_claim",
    );
    roleClaim = checkClaim(roleRaw, "ontology.access.claim_mapping.role_claim");
  }

  // 8. Sensitivity-group readability: every entity's group must be listed by
  //    at least one role, and there must BE roles to list it.
  if (roleNames.length === 0) {
    throw new OntologyCodecError(
      "UNREADABLE_SENSITIVITY_GROUP",
      "ontology.access.roles",
      "no roles are declared, so no sensitivity group can be read",
    );
  }
  const readableGroups = new Set<string>();
  for (const role of roleNames) {
    for (const group of canonical.access.roles[role] as readonly string[]) {
      readableGroups.add(group);
    }
  }

  // 9. Per-entity identifier planning: validated names, post-snake-case
  //    identifiers (≤ 63 bytes, same refusal rule as the table emitter —
  //    never truncated), duplicate detection, and readable groups.
  const plans: RlsTablePlan[] = [];
  const seenTables = new Set<string>();
  for (let i = 0; i < canonical.entities.length; i++) {
    const entity = canonical.entities[
      i
    ] as OntologyDocument["entities"][number];
    const path = `ontology.entities[${i}]`;
    const name = entity.name;
    if (typeof name !== "string" || !IDENTIFIER_RE.test(name)) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        `${path}.name`,
        `entity name "${safeEcho(name)}" is not a safe identifier`,
      );
    }
    const tableId = snakeCase(name);
    if (!/^[a-z][a-z0-9_]*$/.test(tableId) || tableId.length > 63) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        `${path}.name`,
        `entity name "${safeEcho(name)}" does not map to a valid SQL table identifier`,
      );
    }
    for (const [suffix, label] of [
      [POLICY_TENANT_SUFFIX, "tenant isolation policy"],
      [POLICY_ROLE_SUFFIX, "role read policy"],
    ] as const) {
      if (tableId.length + suffix.length > 63) {
        throw new OntologyCodecError(
          "INVALID_IDENTIFIER",
          `${path}.name`,
          `entity name "${safeEcho(name)}" produces a ${label} name exceeding the 63-byte SQL identifier limit`,
        );
      }
    }
    if (seenTables.has(tableId)) {
      throw new OntologyCodecError(
        "DUPLICATE_NAME",
        `${path}.name`,
        `entity "${safeEcho(name)}" collides with an already-planned table identifier "${tableId}"`,
      );
    }
    seenTables.add(tableId);
    const group = (entity as { sensitivity_group?: unknown }).sensitivity_group;
    if (typeof group !== "string") {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.sensitivity_group`,
        `entity "${safeEcho(name)}" has no string sensitivity_group`,
      );
    }
    if (!readableGroups.has(group)) {
      throw new OntologyCodecError(
        "UNREADABLE_SENSITIVITY_GROUP",
        `${path}.sensitivity_group`,
        `sensitivity group "${safeEcho(group)}" of entity "${safeEcho(name)}" is not granted to any role`,
      );
    }
    const roles = roleNames
      .filter((role) =>
        (canonical.access.roles[role] as readonly string[]).includes(group),
      )
      .sort(compareCodePoint);
    plans.push({ tableId, roles });
  }

  // 10. Link tables: a role reads a link only when it can read both ends.
  const entityRoles = new Map(plans.map((plan) => [plan.tableId, plan.roles]));
  for (const link of listLinkTables(canonical.links)) {
    const path = `ontology.links[${safeEcho(link.linkName)}]`;
    const fromRoles = entityRoles.get(link.fromTableId);
    const toRoles = entityRoles.get(link.toTableId);
    if (fromRoles === undefined || toRoles === undefined) {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `link "${safeEcho(link.linkName)}" references an undeclared entity`,
      );
    }
    const { tableId } = link;
    if (
      !/^[a-z][a-z0-9_]*$/.test(tableId) ||
      tableId.length +
        Math.max(POLICY_TENANT_SUFFIX.length, POLICY_ROLE_SUFFIX.length) >
        63
    ) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        path,
        `link "${safeEcho(link.linkName)}" produces a table or policy name that is not a valid SQL identifier of at most 63 bytes`,
      );
    }
    if (seenTables.has(tableId)) {
      throw new OntologyCodecError(
        "DUPLICATE_NAME",
        path,
        `link "${safeEcho(link.linkName)}" collides with an already-planned table identifier "${tableId}"`,
      );
    }
    seenTables.add(tableId);
    plans.push({
      tableId,
      roles: fromRoles.filter((role) => toRoles.includes(role)),
    });
  }

  // 11. Deterministic order: tables sorted by identifier.
  plans.sort((a, b) => compareCodePoint(a.tableId, b.tableId));
  const tenantSetting = `NULLIF(current_setting('${tenantClaim}', true), '')::uuid`;
  const tenantRow = `tenant_id = ${tenantSetting}`;
  const roleSetting = `current_setting('${roleClaim}', true)`;
  // The printed forms are those of PostgreSQL 16, 17 and 18 with
  // search_path = pg_catalog; the check of a database compares with them.
  const printedTenantRow = `(tenant_id = (NULLIF(current_setting('${tenantClaim}'::text, true), ''::text))::uuid)`;
  const printedRoles = (roles: readonly string[]) => {
    if (roles.length === 0) return "false";
    const setting = `current_setting('${roleClaim}'::text, true)`;
    const literals = roles.map((role) => `'${role}'::text`);
    return literals.length === 1
      ? `(${setting} = ${literals[0]})`
      : `(${setting} = ANY (ARRAY[${literals.join(", ")}]))`;
  };
  return plans.map((plan) => {
    // No common reader: the role policy grants nothing (`IN ()` is not SQL).
    const readable =
      plan.roles.length === 0
        ? "false"
        : `${roleSetting} IN (${plan.roles
            .map((role) => `'${role}'`)
            .join(", ")})`;
    return {
      tableId: plan.tableId,
      policies: [
        {
          name: `${plan.tableId}${POLICY_TENANT_SUFFIX}`,
          as: "restrictive",
          for: "all",
          using: tenantRow,
          withCheck: tenantRow,
          printed: printedTenantRow,
          reads: tenantClaim,
        },
        {
          name: `${plan.tableId}${POLICY_ROLE_SUFFIX}`,
          as: "permissive",
          for: "select",
          using: readable,
          printed: printedRoles(plan.roles),
          ...(plan.roles.length > 0 && { reads: roleClaim }),
        },
      ],
    };
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const HEADER =
  "-- GENERATED by @hexagen/ontology PostgresRlsPolicies — do not edit.";

function rowSecurityLines(tableId: string): string[] {
  return [
    `ALTER TABLE "${tableId}" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE "${tableId}" FORCE ROW LEVEL SECURITY;`,
  ];
}

function createPolicyLine(tableId: string, policy: PostgresRlsPolicy): string {
  const withCheck =
    policy.withCheck === undefined ? "" : ` WITH CHECK (${policy.withCheck})`;
  return `CREATE POLICY "${policy.name}" ON "${tableId}" AS ${policy.as.toUpperCase()} FOR ${policy.for.toUpperCase()} USING (${policy.using})${withCheck};`;
}

/**
 * The statements of `rls.sql` without its transaction, one per entry, for code
 * that runs them inside its own.
 */
export function renderPostgresRlsStatements(
  tables: readonly PostgresRlsTable[],
): string[] {
  return tables.flatMap(({ tableId, policies }) => [
    ...rowSecurityLines(tableId),
    ...policies.flatMap((policy) => [
      `DROP POLICY IF EXISTS "${policy.name}" ON "${tableId}";`,
      createPolicyLine(tableId, policy),
    ]),
  ]);
}

/**
 * The content of the `rls.sql` file: one transaction that can run any number
 * of times. It replaces the policies it creates and touches no other.
 */
export function renderPostgresRlsScript(
  tables: readonly PostgresRlsTable[],
): string {
  const lines: string[] = [HEADER, "BEGIN;"];
  for (const table of tables) {
    lines.push("", ...renderPostgresRlsStatements([table]));
  }
  lines.push("", "COMMIT;");
  return `${lines.join("\n")}\n`;
}

/**
 * The statements that protect the tables of a validated ontology document, one
 * per line, for code that picks them out by table. They assume the policies do
 * not exist yet; the `rls.sql` file is `renderPostgresRlsScript`. Never throws.
 */
export function compilePostgresRlsPolicies(
  doc: Validated<OntologyDocument>,
  options: PostgresRlsPoliciesOptions,
): Result<string, OntologyCodecError> {
  const planned = planPostgresRlsPolicies(doc, options);
  if (!planned.success) return planned;
  const lines: string[] = [HEADER];
  for (const { tableId, policies } of planned.value) {
    lines.push(
      "",
      ...rowSecurityLines(tableId),
      ...policies.map((policy) => createPolicyLine(tableId, policy)),
    );
  }
  return ok(`${lines.join("\n")}\n`);
}
