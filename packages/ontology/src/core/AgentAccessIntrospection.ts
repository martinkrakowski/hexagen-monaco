// packages/ontology/src/core/AgentAccessIntrospection.ts
//
// HXO35: agent access introspection. Compiles a Validated<OntologyDocument>
// into (1) the read-only `whoami_access` MCP tool descriptor plus a runtime
// helper `resolveWhoamiAccess` that evaluates a calling agent's identity
// (role or claims map) against `access.roles` / `access.claim_mapping`, and
// (2) a versioned operator skill export (deterministic JSON + Markdown).
//
// Environment-agnostic: ZERO node:*, filesystem, network, or MCP server
// runtime imports live here. Like the other emitters, the walker gates EVERY
// object with the injected `isProxy` detector BEFORE any reflection, and
// every failure path returns `err(OntologyCodecError)` — never throws and
// never treats an unknown state as success.
//
// Determinism: all output ordering is code-point sorted via `compareCodePoint`
// and `deterministicPrettyJson`, so two input documents that differ only in
// key/array order produce byte-identical files. Zero sample values are ever
// echoed: identifiers and keys only, bounded via `safeEcho` in messages.

import type {
  IsProxyDetector,
  OntologyDocument,
  Result,
  Validated,
} from "./OntologyAst.js";
import { OntologyCodecError, err, ok, validatedBrand } from "./OntologyAst.js";
import {
  MAX_ACTIONS,
  MAX_ENTITIES,
  MAX_OBJECT_FIELDS,
  MAX_ROLES,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  MAX_STRING_LENGTH,
  compareCodePoint,
  normalizeOntologyAst,
  safeEcho,
} from "./OntologyCodec.js";
import type { McpToolProfile } from "./McpToolTarget.js";
import {
  DEFAULT_ROLE_CLAIM,
  DEFAULT_TENANT_CLAIM,
} from "./PostgresRlsPolicies.js";
import type { EmittedFile, TargetEmitterPort } from "./TargetEmitterPort.js";
import { deterministicPrettyJson } from "./McpReadToolTarget.js";

/** Safe dotted JWT claim name (same grammar as the RLS emitter). */
const CLAIM_RE =
  /^[A-Za-z][A-Za-z0-9_]{0,30}(\.[A-Za-z][A-Za-z0-9_]{0,30}){0,3}$/;
const MAX_CLAIM_LENGTH = 63;
/** Fixed upper bound on the own keys of any single node in the hostile walk. */
const MAX_OWN_KEYS = 256;
/** Safe identifier: a letter, then letters/digits/underscores, ≤ 63 chars. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;
const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** The only own keys an options bag may carry; anything else is refused. */
const KNOWN_OPTION_KEYS: ReadonlySet<string> = new Set(["isProxy", "profile"]);
/** The only own keys an identity input may carry. */
const KNOWN_IDENTITY_KEYS: ReadonlySet<string> = new Set(["role", "claims"]);

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** Options for the introspection target — `isProxy` is REQUIRED. */
export interface AgentAccessIntrospectionOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
  /** Emission profile; omitted defaults to `"default"`. */
  readonly profile?: McpToolProfile;
}

/** Untrusted identity input for `resolveWhoamiAccess`. */
export interface WhoamiAccessIdentityInput {
  /** Direct role override; must name a declared role to resolve grants. */
  readonly role?: string;
  /** Claims map (e.g. a decoded JWT payload); read via the role claim. */
  readonly claims?: Readonly<Record<string, string>>;
}

/** What a calling agent may read and do, per the ontology's access model. */
export interface WhoamiAccessResult {
  /** Resolved role: the direct `role` or the role-claim value; `null` when
   * neither resolves to a declared role. */
  readonly role: string | null;
  /** Entity names whose sensitivity group is granted to the role, sorted. */
  readonly readableEntities: readonly string[];
  /** Kinetic actions the role may PROPOSE (human approval required), sorted. */
  readonly proposableActions: readonly string[];
  /** Kinetic actions the role may EXECUTE (no approval required), sorted. */
  readonly executableActions: readonly string[];
}

/** JSON Schema object for the `whoami_access` tool arguments. */
export interface WhoamiAccessInputSchema {
  readonly type: "object";
  readonly additionalProperties: false;
  readonly properties: Readonly<{
    role: Readonly<{ type: "string" }>;
    claims: Readonly<{
      type: "object";
      readonly additionalProperties: false;
      readonly properties: Readonly<
        Record<string, Readonly<{ type: "string" }>>
      >;
    }>;
  }>;
  readonly required: readonly string[];
}

/** The read-only `whoami_access` MCP tool descriptor. */
export interface WhoamiAccessToolDescriptor {
  readonly name: "whoami_access";
  readonly description: string;
  readonly readOnly: true;
  readonly claimMapping: Readonly<{
    tenantClaim: string;
    roleClaim: string;
  }>;
  /** All declared roles, code-point sorted. */
  readonly allowedRoles: readonly string[];
  readonly inputSchema: WhoamiAccessInputSchema;
}

/** Per-role capability summary in the operator skill export. */
export interface OperatorSkillRole {
  readonly role: string;
  readonly sensitivityGroups: readonly string[];
  readonly readableEntities: readonly string[];
  readonly proposableActions: readonly string[];
  readonly executableActions: readonly string[];
}

/** Per-entity summary in the operator skill export (metadata only). */
export interface OperatorSkillEntity {
  readonly name: string;
  readonly boundedContext: string | null;
  readonly sensitivityGroup: string;
  readonly identityKeys: readonly string[];
  readonly propertyNames: readonly string[];
}

/** Per-action summary in the operator skill export (metadata only). */
export interface OperatorSkillAction {
  readonly name: string;
  readonly boundedContext: string;
  readonly target: string;
  readonly allowedRoles: readonly string[];
  readonly approvalRequired: boolean;
}

/** Versioned operator skill export, generated strictly from ontology metadata. */
export interface OperatorSkillExport {
  readonly schemaVersion: "1.0";
  readonly ontologySchemaVersion: "1.0";
  readonly profile: McpToolProfile;
  readonly claimMapping: Readonly<{
    tenantClaim: string;
    roleClaim: string;
  }>;
  readonly roles: readonly OperatorSkillRole[];
  readonly entities: readonly OperatorSkillEntity[];
  readonly kineticActions: readonly OperatorSkillAction[];
}

// ---------------------------------------------------------------------------
// Options validation (descriptor-only, mirrors validateMcpToolOptions)
// ---------------------------------------------------------------------------

/** Describe a thrown value without ever throwing (a trap may throw anything). */
function describeCause(cause: unknown): string {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "unprintable error";
  }
}

/**
 * Validate the injected `options` bag of the introspection entry points: the
 * bag must be a plain non-null object, its fields are read through own
 * descriptors only (accessors and throwing reflection are refused), the
 * injected `isProxy` port must be a function, and `profile` — when present —
 * must be a known profile value. Descriptor-only: getters are never invoked.
 */
export function validateIntrospectionOptions(
  options: unknown,
  path: string,
): Result<
  { readonly isProxy: IsProxyDetector; readonly profile: McpToolProfile },
  OntologyCodecError
> {
  // The whole shape probe — including `typeof` and `Array.isArray` — is
  // wrapped: a REVOKED Proxy throws a native TypeError on ANY operation.
  try {
    if (
      options === undefined ||
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path} must be a plain object, not ${
            options === null
              ? "null"
              : Array.isArray(options)
                ? "an array"
                : typeof options
          }`,
        ),
      );
    }
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while inspecting ${path} (revoked Proxy): ${describeCause(cause)}`,
      ),
    );
  }
  const bag = options as object;

  // Read one own data field through its descriptor only (never a getter).
  const readField = (
    key: "isProxy" | "profile",
  ): Result<unknown, OntologyCodecError> => {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch (cause) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "${key}" at ${path}: ${describeCause(cause)}`,
        ),
      );
    }
    if (desc === undefined) return ok(undefined);
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `field "${key}" of ${path} is an accessor (getters are never invoked)`,
        ),
      );
    }
    return ok(desc.value);
  };

  // The detector is itself a field of the bag, so it is the ONLY field read
  // before the Proxy gate runs; key enumeration and `profile` come after it.
  const detector = readField("isProxy");
  if (!detector.success) return detector;
  const isProxy: unknown = detector.value;
  if (typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector`,
      ),
    );
  }
  // Fail-closed Proxy gate over the options bag itself.
  let hostile: boolean;
  try {
    hostile = (isProxy as IsProxyDetector)(options) === true;
  } catch {
    hostile = true;
  }
  if (hostile) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} itself is (or threw while probing as) a Proxy`,
      ),
    );
  }
  // Plain-object check, after the gate so a Proxy's traps never run first.
  try {
    const proto: unknown = Object.getPrototypeOf(bag);
    if (proto !== Object.prototype && proto !== null) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path} must be a plain object (own prototype is not Object.prototype)`,
        ),
      );
    }
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while checking the prototype of ${path}: ${describeCause(cause)}`,
      ),
    );
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(bag);
  } catch (cause) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while listing own keys at ${path}: ${describeCause(cause)}`,
      ),
    );
  }
  if (ownKeys.length > MAX_OBJECT_FIELDS) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `${path} has ${ownKeys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
      ),
    );
  }
  for (const key of ownKeys) {
    if (typeof key === "string" && POLLUTING_KEYS.has(key)) {
      return err(
        new OntologyCodecError(
          "PROTOTYPE_POLLUTION",
          path,
          `${path} has a prototype-polluting own key "${key}"`,
        ),
      );
    }
  }
  for (const key of ownKeys) {
    if (typeof key !== "string" || !KNOWN_OPTION_KEYS.has(key)) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path} has an unknown own key; only "isProxy" and "profile" are accepted`,
        ),
      );
    }
  }
  const profileField = readField("profile");
  if (!profileField.success) return profileField;
  const profile: unknown = profileField.value;
  if (
    profile !== undefined &&
    profile !== "default" &&
    profile !== "read-only"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        `${path}.profile`,
        `${path}.profile must be "default" or "read-only", not ${typeof profile}`,
      ),
    );
  }
  return ok({
    isProxy: isProxy as IsProxyDetector,
    profile: profile === undefined ? "default" : profile,
  });
}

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
 * and unbounded trees. Throws `OntologyCodecError` (caught by the public
 * entry points, never escapes).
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
      `introspection traversal exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `introspection traversal exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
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
    if (POLLUTING_KEYS.has(key)) {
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
    if (typeof child === "string") {
      // Bound string values BEFORE the normalizer clones the tree: an
      // unbounded string on an unknown (omitted) field would still be cloned.
      if (child.length > MAX_STRING_LENGTH) {
        throw new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${path}.${key}`,
          `string value at ${path}.${key} exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
        );
      }
      continue;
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

// ---------------------------------------------------------------------------
// Shared AST projection
// ---------------------------------------------------------------------------

interface IntrospectionPlan {
  readonly profile: McpToolProfile;
  readonly claimMapping: { tenantClaim: string; roleClaim: string };
  /** All declared roles, code-point sorted. */
  readonly roleNames: readonly string[];
  readonly roles: Readonly<Record<string, readonly string[]>>;
  readonly entities: readonly {
    name: string;
    boundedContext: string | null;
    sensitivityGroup: string;
    identityKeys: readonly string[];
    propertyNames: readonly string[];
    readableRoles: readonly string[];
  }[];
  readonly actions: readonly {
    name: string;
    boundedContext: string;
    target: string;
    allowedRoles: readonly string[];
    approvalRequired: boolean;
  }[];
}

function checkIdentifier(name: string, path: string, kind: string): string {
  if (typeof name !== "string" || !IDENTIFIER_RE.test(name)) {
    throw new OntologyCodecError(
      "INVALID_IDENTIFIER",
      path,
      `${kind} "${safeEcho(name)}" at ${path} is not a safe identifier`,
    );
  }
  return name;
}

/**
 * Gate, brand-check, unwrap, normalise and project the validated document
 * into a canonical introspection plan. Throws `OntologyCodecError` on every
 * refusal path (caught by the public entry points, never escapes).
 */
function buildPlan(
  doc: Validated<OntologyDocument>,
  options: {
    readonly isProxy: IsProxyDetector;
    readonly profile: McpToolProfile;
  },
): IntrospectionPlan {
  // 1. Fail-closed detector gate BEFORE anything else.
  const isProxy = options.isProxy;
  if (typeof isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "no proxy detector supplied; refusing the document",
    );
  }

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
    !Array.isArray(optionalOwnValue(ast, "entities", "ontology.entities")) ||
    !Array.isArray(
      optionalOwnValue(ast, "kinetic_actions", "ontology.kinetic_actions"),
    )
  ) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      "ontology",
      "the validated AST is missing required structural fields (access, entities, kinetic_actions) or has an invalid schema_version",
    );
  }

  // 5. Canonical normalisation (throws OntologyCodecError on bounds /
  //    hostile shapes; caught by the public entry points).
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
  const roleNames = Object.keys(canonical.access.roles).sort(compareCodePoint);
  if (roleNames.length > MAX_ROLES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.access.roles",
      `document has ${roleNames.length} roles, exceeding MAX_ROLES (${MAX_ROLES})`,
    );
  }
  if (canonical.kinetic_actions.length > MAX_ACTIONS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.kinetic_actions",
      `document has ${canonical.kinetic_actions.length} kinetic actions, exceeding MAX_ACTIONS (${MAX_ACTIONS})`,
    );
  }
  if (roleNames.length === 0) {
    throw new OntologyCodecError(
      "UNREADABLE_SENSITIVITY_GROUP",
      "ontology.access.roles",
      "no roles are declared, so no sensitivity group can be read",
    );
  }
  for (const role of roleNames) {
    checkIdentifier(
      role,
      `ontology.access.roles.${safeEcho(role)}`,
      "role name",
    );
    if ((canonical.access.roles[role] as readonly string[]).length > 0) {
      for (const group of canonical.access.roles[role] as readonly string[]) {
        if (typeof group !== "string") {
          throw new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `ontology.access.roles.${safeEcho(role)}`,
            `sensitivity groups of role "${safeEcho(role)}" must be strings`,
          );
        }
      }
    }
  }

  // 7. Claim mapping (validated claim names; defaults mirror the RLS emitter).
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
    tenantClaim = checkClaim(
      ownValue(
        claimMappingRaw,
        "tenant_claim",
        "ontology.access.claim_mapping.tenant_claim",
      ) as string,
      "ontology.access.claim_mapping.tenant_claim",
    );
    roleClaim = checkClaim(
      ownValue(
        claimMappingRaw,
        "role_claim",
        "ontology.access.claim_mapping.role_claim",
      ) as string,
      "ontology.access.claim_mapping.role_claim",
    );
  }

  // 8. Sensitivity-group readability: every entity's group must be granted to
  //    at least one declared role.
  const readableGroups = new Set<string>();
  for (const role of roleNames) {
    for (const group of canonical.access.roles[role] as readonly string[]) {
      readableGroups.add(group);
    }
  }
  const entities = canonical.entities.map((entity) => {
    const path = `ontology.entities[${safeEcho(entity.name)}]`;
    checkIdentifier(entity.name, `${path}.name`, "entity name");
    const group = entity.sensitivity_group;
    if (typeof group !== "string") {
      throw new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.sensitivity_group`,
        `entity "${safeEcho(entity.name)}" has no string sensitivity_group`,
      );
    }
    if (!readableGroups.has(group)) {
      throw new OntologyCodecError(
        "UNREADABLE_SENSITIVITY_GROUP",
        `${path}.sensitivity_group`,
        `sensitivity group "${safeEcho(group)}" of entity "${safeEcho(entity.name)}" is not granted to any role`,
      );
    }
    const readableRoles = roleNames.filter((role) =>
      (canonical.access.roles[role] as readonly string[]).includes(group),
    );
    return {
      name: entity.name,
      boundedContext: entity.bounded_context ?? null,
      sensitivityGroup: group,
      identityKeys: [...entity.identity_keys].sort(compareCodePoint),
      propertyNames: Object.keys(entity.properties).sort(compareCodePoint),
      readableRoles,
    };
  });

  // 9. Kinetic actions: every allowed role must be declared.
  const actions = canonical.kinetic_actions.map((action) => {
    const path = `ontology.kinetic_actions[${safeEcho(action.name)}]`;
    checkIdentifier(action.name, `${path}.name`, "kinetic action name");
    checkIdentifier(action.target, `${path}.target`, "kinetic action target");
    const allowedRoles = [...action.allowed_roles].sort(compareCodePoint);
    if (allowedRoles.length > MAX_ROLES) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `${path}.allowed_roles`,
        `kinetic action "${safeEcho(action.name)}" lists ${allowedRoles.length} roles, exceeding MAX_ROLES (${MAX_ROLES})`,
      );
    }
    for (const role of allowedRoles) {
      if (!roleNames.includes(role)) {
        throw new OntologyCodecError(
          "UNKNOWN_ROLE",
          `${path}.allowed_roles`,
          `kinetic action "${safeEcho(action.name)}" references the undeclared role "${safeEcho(role)}"`,
        );
      }
    }
    return {
      name: action.name,
      boundedContext: action.bounded_context,
      target: action.target,
      allowedRoles,
      approvalRequired: action.requires_approval !== false,
    };
  });

  return Object.freeze({
    profile: options.profile,
    claimMapping: Object.freeze({ tenantClaim, roleClaim }),
    roleNames: Object.freeze(roleNames),
    roles: canonical.access.roles,
    entities: Object.freeze(entities),
    actions: Object.freeze(actions),
  });
}

// ---------------------------------------------------------------------------
// whoami_access descriptor
// ---------------------------------------------------------------------------

/**
 * Compile the read-only `whoami_access` MCP tool descriptor from a VALIDATED
 * ontology. Introspection is read-only, so the tool is emitted for BOTH the
 * `"default"` and `"read-only"` profiles. Never throws.
 */
export function compileWhoamiAccessTool(
  doc: Validated<OntologyDocument>,
  options: AgentAccessIntrospectionOptions,
): Result<WhoamiAccessToolDescriptor, OntologyCodecError> {
  const validated = validateIntrospectionOptions(options, "options");
  if (!validated.success) return validated;
  let descriptor: WhoamiAccessToolDescriptor;
  try {
    const plan = buildPlan(doc, validated.value);
    descriptor = Object.freeze({
      name: "whoami_access" as const,
      description:
        'Introspect the calling agent\'s own access: the resolved role, readable entities, and kinetic actions it may propose or execute. Supply "role" directly or a "claims" map carrying the role claim.',
      readOnly: true as const,
      claimMapping: plan.claimMapping,
      allowedRoles: plan.roleNames,
      inputSchema: Object.freeze({
        type: "object" as const,
        additionalProperties: false as const,
        properties: Object.freeze({
          role: Object.freeze({ type: "string" as const }),
          claims: Object.freeze({
            type: "object" as const,
            additionalProperties: false as const,
            properties: Object.freeze({
              [plan.claimMapping.roleClaim]: Object.freeze({
                type: "string" as const,
              }),
            }),
          }),
        }),
        required: Object.freeze([]) as readonly string[],
      }),
    });
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `whoami_access compilation refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
  return ok(descriptor);
}

// ---------------------------------------------------------------------------
// resolveWhoamiAccess
// ---------------------------------------------------------------------------

/**
 * Validate the untrusted `identity` input of `resolveWhoamiAccess`:
 * descriptor-only reads (accessors and Proxies are refused), plain-object
 * check, no prototype-polluting keys, only `role` / `claims` own keys,
 * bounded field count and string length. Throws `OntologyCodecError`.
 */
function validateIdentity(
  identity: WhoamiAccessIdentityInput,
  isProxy: IsProxyDetector,
): {
  role: string | undefined;
  claims: Readonly<Record<string, string>> | undefined;
} {
  try {
    if (
      identity === undefined ||
      identity === null ||
      typeof identity !== "object" ||
      Array.isArray(identity)
    ) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity",
        `identity must be a plain object, not ${
          identity === null
            ? "null"
            : Array.isArray(identity)
              ? "an array"
              : typeof identity
        }`,
      );
    }
  } catch (cause) {
    if (cause instanceof OntologyCodecError) throw cause;
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity",
      `reflection threw while inspecting identity (revoked Proxy): ${describeCause(cause)}`,
    );
  }
  const bag = identity as object;

  let proxyHostile: boolean;
  try {
    proxyHostile = isProxy(bag) === true;
  } catch {
    proxyHostile = true;
  }
  if (proxyHostile) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity",
      "identity is (or threw while probing as) a Proxy",
    );
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(bag);
  } catch (cause) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity",
      `reflection threw while checking the prototype of identity: ${describeCause(cause)}`,
    );
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity",
      "identity must be a plain object (own prototype is not Object.prototype)",
    );
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(bag);
  } catch (cause) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity",
      `reflection threw while listing own keys of identity: ${describeCause(cause)}`,
    );
  }
  if (ownKeys.length > MAX_OBJECT_FIELDS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "identity",
      `identity has ${ownKeys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
    );
  }
  for (const key of ownKeys) {
    if (typeof key === "string" && POLLUTING_KEYS.has(key)) {
      throw new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        "identity",
        `identity has a prototype-polluting own key "${key}"`,
      );
    }
  }
  for (const key of ownKeys) {
    if (typeof key !== "string" || !KNOWN_IDENTITY_KEYS.has(key)) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity",
        'identity has an unknown own key; only "role" and "claims" are accepted',
      );
    }
  }

  const readField = (key: "role" | "claims"): unknown => {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch (cause) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity",
        `reflection threw while reading "${key}" of identity: ${describeCause(cause)}`,
      );
    }
    if (desc === undefined) return undefined;
    if ("get" in desc || "set" in desc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity",
        `field "${key}" of identity is an accessor (getters are never invoked)`,
      );
    }
    return desc.value;
  };

  const roleRaw = readField("role");
  if (
    roleRaw !== undefined &&
    (typeof roleRaw !== "string" || roleRaw.length > MAX_STRING_LENGTH)
  ) {
    throw new OntologyCodecError(
      typeof roleRaw === "string" ? "BOUNDS_EXCEEDED" : "HOSTILE_INPUT",
      "identity.role",
      `identity.role must be a string of at most ${MAX_STRING_LENGTH} characters`,
    );
  }

  const claimsRaw = readField("claims");
  if (claimsRaw === undefined) {
    return { role: roleRaw as string | undefined, claims: undefined };
  }
  if (claimsRaw === null || typeof claimsRaw !== "object") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity.claims",
      "identity.claims must be a plain object",
    );
  }
  // Fail-closed Proxy gate BEFORE any reflection (Array.isArray, prototype
  // inspection, key enumeration) can touch the value: a positive or throwing
  // detector is treated as hostile.
  let claimsHostile: boolean;
  try {
    claimsHostile = isProxy(claimsRaw) === true;
  } catch {
    claimsHostile = true;
  }
  if (claimsHostile) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity.claims",
      "identity.claims is (or threw while probing as) a Proxy",
    );
  }
  if (Array.isArray(claimsRaw) || !isPlainish(claimsRaw)) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity.claims",
      "identity.claims must be a plain object",
    );
  }
  let claimKeys: (string | symbol)[];
  try {
    claimKeys = Reflect.ownKeys(claimsRaw);
  } catch (cause) {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "identity.claims",
      `reflection threw while listing own keys of identity.claims: ${describeCause(cause)}`,
    );
  }
  if (claimKeys.length > MAX_OBJECT_FIELDS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "identity.claims",
      `identity.claims has ${claimKeys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
    );
  }
  const claims: Record<string, string> = {};
  for (const key of claimKeys) {
    if (typeof key !== "string") {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity.claims",
        "identity.claims has a symbol own key",
      );
    }
    if (POLLUTING_KEYS.has(key)) {
      throw new OntologyCodecError(
        "PROTOTYPE_POLLUTION",
        "identity.claims",
        `identity.claims has a prototype-polluting own key "${key}"`,
      );
    }
    if (key.length > MAX_STRING_LENGTH) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "identity.claims",
        `claim key of identity.claims exceeds MAX_STRING_LENGTH (${MAX_STRING_LENGTH})`,
      );
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(claimsRaw, key);
    } catch (cause) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity.claims",
        `reflection threw while reading "${safeEcho(key)}" of identity.claims: ${describeCause(cause)}`,
      );
    }
    if (!desc) continue;
    if ("get" in desc || "set" in desc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        "identity.claims",
        `claim "${safeEcho(key)}" of identity.claims is an accessor (getters are never invoked)`,
      );
    }
    const value = desc.value;
    if (typeof value !== "string" || value.length > MAX_STRING_LENGTH) {
      throw new OntologyCodecError(
        typeof value === "string" ? "BOUNDS_EXCEEDED" : "HOSTILE_INPUT",
        "identity.claims",
        `claim "${safeEcho(key)}" of identity.claims must be a string of at most ${MAX_STRING_LENGTH} characters`,
      );
    }
    claims[key] = value;
  }
  return { role: roleRaw as string | undefined, claims };
}

/**
 * Evaluate a calling agent's identity against the ontology's access model.
 * The role is resolved from the direct `role` override or from the role-claim
 * value inside `claims` (defaulting to `DEFAULT_ROLE_CLAIM`). An identity
 * that does not resolve to a declared role yields `role: null` and empty
 * capability lists. With `profile: "read-only"` the action lists are empty.
 * Never throws.
 */
export function resolveWhoamiAccess(
  doc: Validated<OntologyDocument>,
  identity: WhoamiAccessIdentityInput,
  options: AgentAccessIntrospectionOptions,
): Result<WhoamiAccessResult, OntologyCodecError> {
  try {
    const validated = validateIntrospectionOptions(options, "options");
    if (!validated.success) return validated;
    const plan = buildPlan(doc, validated.value);
    const { role: roleInput, claims } = validateIdentity(
      identity,
      validated.value.isProxy,
    );
    const roleClaimValue = claims?.[plan.claimMapping.roleClaim];
    const candidate = roleInput ?? roleClaimValue ?? null;
    const declared =
      candidate !== null && plan.roleNames.includes(candidate)
        ? candidate
        : null;
    const readableEntities =
      declared === null
        ? []
        : plan.entities
            .filter((entity) => entity.readableRoles.includes(declared))
            .map((entity) => entity.name)
            .sort(compareCodePoint);
    const proposableActions =
      declared !== null && plan.profile !== "read-only"
        ? plan.actions
            .filter(
              (action) =>
                action.approvalRequired &&
                action.allowedRoles.includes(declared),
            )
            .map((action) => action.name)
            .sort(compareCodePoint)
        : [];
    const executableActions =
      declared !== null && plan.profile !== "read-only"
        ? plan.actions
            .filter(
              (action) =>
                !action.approvalRequired &&
                action.allowedRoles.includes(declared),
            )
            .map((action) => action.name)
            .sort(compareCodePoint)
        : [];
    return ok(
      Object.freeze({
        role: declared,
        readableEntities: Object.freeze(readableEntities),
        proposableActions: Object.freeze(proposableActions),
        executableActions: Object.freeze(executableActions),
      }),
    );
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `whoami_access resolution refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Operator skill export
// ---------------------------------------------------------------------------

/**
 * Compile the versioned operator skill export from a VALIDATED ontology:
 * schemaVersion `"1.0"`, profile, claim mapping, per-role capabilities,
 * entity summaries, and kinetic action summaries — metadata only, never any
 * sample value. Never throws.
 */
export function compileOperatorSkillExport(
  doc: Validated<OntologyDocument>,
  options: AgentAccessIntrospectionOptions,
): Result<OperatorSkillExport, OntologyCodecError> {
  const validated = validateIntrospectionOptions(options, "options");
  if (!validated.success) return validated;
  try {
    const plan = buildPlan(doc, validated.value);
    type MutableRoleCapabilities = {
      role: string;
      sensitivityGroups: readonly string[];
      readableEntities: string[];
      proposableActions: string[];
      executableActions: string[];
    };
    const roleCapabilities = new Map<string, MutableRoleCapabilities>();
    for (const role of plan.roleNames) {
      roleCapabilities.set(role, {
        role,
        sensitivityGroups: Object.freeze(
          [...(plan.roles[role] as readonly string[])].sort(compareCodePoint),
        ),
        readableEntities: [],
        proposableActions: [],
        executableActions: [],
      });
    }
    for (const entity of plan.entities) {
      for (const role of entity.readableRoles) {
        roleCapabilities.get(role)?.readableEntities.push(entity.name);
      }
    }
    for (const action of plan.actions) {
      if (plan.profile === "read-only") break;
      const list = action.approvalRequired
        ? "proposableActions"
        : "executableActions";
      for (const role of action.allowedRoles) {
        roleCapabilities.get(role)?.[list].push(action.name);
      }
    }
    const skill: OperatorSkillExport = Object.freeze({
      schemaVersion: "1.0" as const,
      ontologySchemaVersion: "1.0" as const,
      profile: plan.profile,
      claimMapping: plan.claimMapping,
      roles: Object.freeze(
        plan.roleNames.map((role) => {
          const caps = roleCapabilities.get(role) as MutableRoleCapabilities;
          return Object.freeze({
            role,
            sensitivityGroups: caps.sensitivityGroups,
            readableEntities: Object.freeze(
              [...caps.readableEntities].sort(compareCodePoint),
            ),
            proposableActions: Object.freeze(
              [...caps.proposableActions].sort(compareCodePoint),
            ),
            executableActions: Object.freeze(
              [...caps.executableActions].sort(compareCodePoint),
            ),
          });
        }),
      ),
      entities: Object.freeze(
        plan.entities.map((entity) =>
          Object.freeze({
            name: entity.name,
            boundedContext: entity.boundedContext,
            sensitivityGroup: entity.sensitivityGroup,
            identityKeys: Object.freeze(entity.identityKeys),
            propertyNames: Object.freeze(entity.propertyNames),
          }),
        ),
      ),
      kineticActions: Object.freeze(
        [...plan.actions]
          .sort((a, b) => compareCodePoint(a.name, b.name))
          .map((action) =>
            Object.freeze({
              ...action,
              allowedRoles: Object.freeze([...action.allowedRoles]),
            }),
          ),
      ),
    });
    return ok(skill);
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `operator skill compilation refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

/**
 * Render the operator skill export as deterministic Markdown with sections
 * `# Operator Skill`, `## Claim Mapping`, `## Roles`, `## Entities`, and
 * `## Kinetic Actions`, ending with a trailing newline. Identifiers only —
 * no sample values are ever echoed.
 */
export function formatOperatorSkillMarkdown(
  skill: OperatorSkillExport,
): string {
  const lines: string[] = ["# Operator Skill", "", "## Claim Mapping", ""];
  lines.push(`- tenantClaim: ${skill.claimMapping.tenantClaim}`);
  lines.push(`- roleClaim: ${skill.claimMapping.roleClaim}`);
  lines.push(`- profile: ${skill.profile}`, "");
  lines.push("## Roles", "");
  for (const role of skill.roles) {
    lines.push(`### ${role.role}`, "");
    lines.push(`- sensitivityGroups: ${joinOrNone(role.sensitivityGroups)}`);
    lines.push(`- readableEntities: ${joinOrNone(role.readableEntities)}`);
    lines.push(`- proposableActions: ${joinOrNone(role.proposableActions)}`);
    lines.push(`- executableActions: ${joinOrNone(role.executableActions)}`);
    lines.push("");
  }
  lines.push("## Entities", "");
  for (const entity of skill.entities) {
    lines.push(`### ${entity.name}`, "");
    lines.push(`- boundedContext: ${entity.boundedContext ?? "(none)"}`);
    lines.push(`- sensitivityGroup: ${entity.sensitivityGroup}`);
    lines.push(`- identityKeys: ${joinOrNone(entity.identityKeys)}`);
    lines.push(`- propertyNames: ${joinOrNone(entity.propertyNames)}`);
    lines.push("");
  }
  lines.push("## Kinetic Actions", "");
  for (const action of skill.kineticActions) {
    lines.push(`### ${action.name}`, "");
    lines.push(`- boundedContext: ${action.boundedContext}`);
    lines.push(`- target: ${action.target}`);
    lines.push(`- allowedRoles: ${joinOrNone(action.allowedRoles)}`);
    lines.push(`- approvalRequired: ${action.approvalRequired}`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function joinOrNone(values: readonly string[]): string {
  return values.length === 0 ? "(none)" : values.join(", ");
}

// ---------------------------------------------------------------------------
// Target emitter
// ---------------------------------------------------------------------------

/**
 * Compose the introspection emission for a VALIDATED ontology:
 * `mcp-whoami-access.json`, `operator-skill.json`, and `operator-skill.md`,
 * sorted by `path` via `compareCodePoint`. Never throws.
 */
export function compileAgentAccessIntrospection(
  doc: Validated<OntologyDocument>,
  options: AgentAccessIntrospectionOptions,
): Result<readonly EmittedFile[], OntologyCodecError> {
  const validated = validateIntrospectionOptions(options, "options");
  if (!validated.success) return validated;
  try {
    const descriptor = compileWhoamiAccessTool(doc, options);
    if (!descriptor.success) return descriptor;
    const skill = compileOperatorSkillExport(doc, options);
    if (!skill.success) return skill;
    const files: EmittedFile[] = [
      {
        path: "mcp-whoami-access.json",
        content: `${deterministicPrettyJson(descriptor.value)}\n`,
      },
      {
        path: "operator-skill.json",
        content: `${deterministicPrettyJson(skill.value)}\n`,
      },
      {
        path: "operator-skill.md",
        content: formatOperatorSkillMarkdown(skill.value),
      },
    ];
    return ok(
      Object.freeze(files.sort((a, b) => compareCodePoint(a.path, b.path))),
    );
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `introspection emission refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

/** Agent access introspection target emitter (fail-closed, byte-stable). */
export class AgentAccessIntrospectionEmitter implements TargetEmitterPort {
  readonly targetId = "agent-access-introspection";
  // Stored as-is; NO property of `options` is read here, so a hostile
  // options bag (Proxy, throwing getters) can never throw at construction.
  private readonly rawOptions: AgentAccessIntrospectionOptions;

  constructor(options: AgentAccessIntrospectionOptions) {
    this.rawOptions = options;
  }

  emit(
    doc: Validated<OntologyDocument>,
  ): Result<readonly EmittedFile[], OntologyCodecError> {
    return compileAgentAccessIntrospection(doc, this.rawOptions);
  }
}

/** Factory: constructs the introspection emitter (isProxy is required). */
export function createAgentAccessIntrospectionEmitter(
  options: AgentAccessIntrospectionOptions,
): TargetEmitterPort {
  return new AgentAccessIntrospectionEmitter(options);
}
