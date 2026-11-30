// packages/ontology/src/core/OntologyAst.ts
//
// Environment-agnostic Ontology AST, Result/Validated types, and the typed
// error carried by every refusal the boundary codec emits. ZERO Node,
// filesystem, or network imports live here — this file is portable to a
// browser, a worker, or a Node process (layer rule: core/ is pure).

/** Detects whether an untrusted value is a Proxy (e.g. `util.types.isProxy`).
 * Injected by the infrastructure layer; `core/` must never import `node:*`. */
export type IsProxyDetector = (value: unknown) => boolean;

/**
 * Local Result variant with E pinned to OntologyCodecError: the boundary
 * returns a typed refusal instead of throwing, and the narrow error type is
 * part of the public contract consumed by every downstream lane.
 */
export type Result<T, E = OntologyCodecError> =
  | { success: true; value: T }
  | { success: false; error: E };

export function ok<T, E = OntologyCodecError>(value: T): Result<T, E> {
  return { success: true, value };
}

export function err<E, T = never>(error: E): Result<T, E> {
  return { success: false, error };
}

/** Brand marker for the validated-AST type. */
export const validatedBrand = Symbol("OntologyAst.validated");

/**
 * A value that has passed the trust boundary: every byte of the wrapped AST
 * has been decoded through own-property descriptors, bounded enumeration, and
 * semantic validation. Downstream lanes must accept `Validated<T>` — never a
 * raw `T` — so untrusted input cannot be smuggled past the codec.
 */
export type Validated<T> = {
  readonly [validatedBrand]: "OntologyAst";
  readonly value: T;
};

/**
 * Module-private registry of every wrapper created by `markValidated`.
 * Branding alone is forgeable at runtime (any object can carry the symbol),
 * so the codec additionally checks membership here before unwrapping.
 */
const validatedObjects = new WeakSet<object>();

/** Wrap an already-validated AST value in the `Validated` brand. */
export function markValidated<T>(value: T): Validated<T> {
  const wrapped = { [validatedBrand]: "OntologyAst", value } as Validated<T>;
  Object.freeze(wrapped);
  validatedObjects.add(wrapped);
  return wrapped;
}

/**
 * Type guard for the branded wrapper: true only for objects created by
 * `markValidated` in this module. Forged look-alikes (plain objects carrying
 * the brand symbol with a hostile `value` getter) are refused.
 */
export function isValidated(value: unknown): value is Validated<unknown> {
  return (
    typeof value === "object" && value !== null && validatedObjects.has(value)
  );
}

/** Typed refusal reasons for the ontology trust boundary. */
export type OntologyCodecErrorCode =
  | "MALFORMED_ONTOLOGY"
  | "HOSTILE_INPUT"
  | "PROTOTYPE_POLLUTION"
  | "BOUNDS_EXCEEDED"
  | "INVALID_IDENTIFIER"
  | "UNSUPPORTED_TYPE"
  | "DUPLICATE_NAME"
  | "UNKNOWN_BOUNDED_CONTEXT"
  | "UNKNOWN_ROLE"
  | "UNREADABLE_SENSITIVITY_GROUP"
  | "UNKNOWN_ENTITY"
  | "UNKNOWN_FIELD"
  | "INCOMPATIBLE_OPERATOR"
  | "INVALID_VALUE_TYPE"
  | "DANGLING_LINK"
  | "CARDINALITY_MISMATCH"
  | "DESTRUCTIVE_CHANGE_REFUSED";

/** Typed error carried by every `err(...)` the codec returns. */
export class OntologyCodecError extends Error {
  readonly code: OntologyCodecErrorCode;
  readonly path: string;

  constructor(code: OntologyCodecErrorCode, path: string, message: string) {
    super(message);
    this.name = "OntologyCodecError";
    this.code = code;
    this.path = path;
  }
}

// ---------------------------------------------------------------------------
// Ontology AST
// ---------------------------------------------------------------------------

export type OntologyPropertyType =
  | "string"
  | "uuid"
  | "number"
  | "boolean"
  | "enum";

/**
 * Certification status of a contract element. Absent means `"draft"` — the
 * field is omitted from the AST so existing snapshots stay byte-identical.
 */
export type OntologyCertificationStatus = "draft" | "certified";

export interface OntologyProperty {
  readonly type: OntologyPropertyType;
  readonly enum_values?: readonly string[];
  readonly description?: string;
  readonly certification_status?: OntologyCertificationStatus;
}

/**
 * One structured provenance pointer: which connector supplied the entity's
 * rows, from which physical table (or document set), keyed by which column.
 * Exactly one of `table` / `document_set` must be present.
 */
export interface OntologyStructuredProvenance {
  readonly connector: string;
  readonly table?: string;
  readonly document_set?: string;
  readonly key_column: string;
}

export interface OntologyEntity {
  readonly name: string;
  readonly sensitivity_group: string;
  readonly identity_keys: readonly string[];
  readonly properties: Readonly<Record<string, OntologyProperty>>;
  readonly provenance?: readonly string[];
  readonly structured_provenance?: readonly OntologyStructuredProvenance[];
  readonly bounded_context?: string;
  readonly certification_status?: OntologyCertificationStatus;
}

export type OntologyCardinality =
  | "one_to_one"
  | "one_to_many"
  | "many_to_one"
  | "many_to_many";

export interface OntologyJoin {
  readonly from_field: string;
  readonly to_field: string;
}

export interface OntologyLink {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly cardinality: OntologyCardinality;
  readonly join: OntologyJoin;
  readonly certification_status?: OntologyCertificationStatus;
}

export type OntologyInvariantScope = "entity" | "target";

export type OntologyInvariantOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in";

export interface OntologyInvariant {
  readonly scope: OntologyInvariantScope;
  readonly field: string;
  readonly op: OntologyInvariantOp;
  readonly value: string | number | boolean | readonly (string | number)[];
}

export interface OntologyKineticAction {
  readonly name: string;
  readonly bounded_context: string;
  readonly target: string;
  readonly allowed_roles: readonly string[];
  readonly payload: Readonly<Record<string, OntologyProperty>>;
  readonly invariants: readonly OntologyInvariant[];
  readonly certification_status?: OntologyCertificationStatus;
  /**
   * `undefined` (absent) means human approval IS required (fail closed).
   * `false` marks an action that may run without approval.
   */
  readonly requires_approval?: boolean;
}

/** Tenant and role JWT claim names used for row-level security mapping. */
export interface OntologyClaimMapping {
  readonly tenant_claim: string;
  readonly role_claim: string;
}

export interface OntologyAccess {
  readonly roles: Readonly<Record<string, readonly string[]>>;
  readonly claim_mapping?: OntologyClaimMapping;
}

export interface OntologyDocument {
  readonly schema_version: "1.0";
  readonly access: OntologyAccess;
  readonly entities: readonly OntologyEntity[];
  readonly links: readonly OntologyLink[];
  readonly kinetic_actions: readonly OntologyKineticAction[];
}
