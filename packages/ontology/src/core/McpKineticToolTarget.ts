// packages/ontology/src/core/McpKineticToolTarget.ts
//
// HXO6: MCP kinetic (write) tool descriptors with human-approval gates.
// Compiles a Validated<OntologyDocument> into deterministic, byte-stable
// kinetic tool descriptors per kinetic action (name, description, JSON
// inputSchema built from the action payload, role gating, and an approval
// gate) and implements TargetEmitterPort with targetId "mcp-kinetic-tools",
// emitting mcp-kinetic-tools.json.
//
// Environment-agnostic: ZERO node:*, filesystem, network, or MCP server
// runtime imports live here. Like McpReadToolTarget, the walker gates EVERY
// object with the injected `isProxy` detector BEFORE any reflection, and
// every failure path returns `err(OntologyCodecError)` — never throws and
// never treats an unknown state as success.
//
// Deliberately independent of McpReadToolTarget's runtime logic: only its
// public TYPES are imported, so the two targets can be composed later.
//
// Approval semantics (fail closed): `action.requires_approval === undefined`
// means human approval IS required; only an explicit `false` marks an action
// as approval-free.

import type {
  IsProxyDetector,
  OntologyDocument,
  OntologyInvariant,
  OntologyInvariantOp,
  OntologyInvariantScope,
  OntologyProperty,
  Result,
  Validated,
} from "./OntologyAst.js";
import { err, ok, OntologyCodecError, validatedBrand } from "./OntologyAst.js";
import {
  MAX_ACTIONS,
  MAX_ALLOWED_ROLES,
  MAX_FIELDS_PER_ENTITY,
  MAX_INVARIANTS,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  normalizeOntologyAst,
  safeEcho,
} from "./OntologyCodec.js";
import type {
  McpReadToolPropertySchema,
  McpReadToolTargetOptions,
} from "./McpReadToolTarget.js";
import type { EmittedFile, TargetEmitterPort } from "./TargetEmitterPort.js";
import {
  validateMcpToolOptions,
  type McpToolProfile,
} from "./McpToolTarget.js";

/** Kinetic emitter options: the same injected-detector shape as the read
 * emitter, plus the composite emission `profile` — which is REFUSED when
 * `"read-only"`: direct kinetic emitters never run under a read-only
 * profile (the composite composer suppresses kinetic emission instead). */
export interface McpKineticToolTargetOptions extends McpReadToolTargetOptions {
  /** Emission profile; omitted defaults to `"default"`. `"read-only"` is
   * refused on every direct kinetic emitter entry point. */
  readonly profile?: McpToolProfile;
}

/** Human-approval gate for one kinetic tool (fail closed). */
export interface McpKineticApprovalGate {
  /**
   * `true` when human approval is required: either the action explicitly
   * declares `requires_approval: true`, or the field is absent (default).
   */
  readonly required: boolean;
  /** Roles allowed to request the action, code-point sorted. */
  readonly allowedRoles: readonly string[];
}

/** One executable invariant attached to a kinetic tool. */
export interface McpKineticToolInvariant {
  readonly scope: OntologyInvariantScope;
  readonly field: string;
  readonly op: OntologyInvariantOp;
  readonly value: string | number | boolean | readonly (string | number)[];
}

/** JSON Schema object for the kinetic tool's arguments (the full payload). */
export interface McpKineticToolInputSchema {
  readonly type: "object";
  readonly additionalProperties: false;
  readonly properties: Readonly<Record<string, McpReadToolPropertySchema>>;
  /** Every payload property is required, code-point sorted. */
  readonly required: readonly string[];
}

/**
 * One kinetic MCP tool descriptor. Every field is deterministic; the JSON
 * serialisation is byte-stable via `deterministicKineticToolJson`.
 */
export interface McpKineticToolDescriptor {
  /** `snakeCase(action.name)` — e.g. `stage_invoice_entry`. */
  readonly name: string;
  /** Deterministic kinetic description. */
  readonly description: string;
  readonly readOnly: false;
  readonly boundedContext: string;
  /** Target entity name. */
  readonly target: string;
  /** Roles allowed to invoke the action, code-point sorted. */
  readonly allowedRoles: readonly string[];
  /** Human-approval gate (fail closed on an absent `requires_approval`). */
  readonly approvalGate: McpKineticApprovalGate;
  readonly inputSchema: McpKineticToolInputSchema;
  readonly invariants: readonly McpKineticToolInvariant[];
}

// ---------------------------------------------------------------------------
// Naming (local equivalent of the private helper in McpReadToolTarget.ts)
// ---------------------------------------------------------------------------

/** Ontology names must be safe in code, SQL and URLs. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

const SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  "string",
  "uuid",
  "number",
  "boolean",
  "enum",
]);

const INVARIANT_SCOPES: ReadonlySet<string> = new Set(["entity", "target"]);

const INVARIANT_OPS: ReadonlySet<string> = new Set([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
]);

/** snake_case for tool names: `StageInvoice` and `stage_invoice` collide. */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Hostile-input walk (fail closed, BEFORE any reflection)
// ---------------------------------------------------------------------------

interface WalkState {
  nodes: number;
}

/**
 * Recursively gate EVERY object/function below `value` with the injected
 * `isProxy` detector BEFORE any reflection on it, refusing accessors,
 * prototype-polluting own keys, nested `null` nodes, unbounded trees, and
 * objects whose own-key count exceeds MAX_OBJECT_FIELDS.
 * Throws `OntologyCodecError` (caught by the public entry points, never
 * escapes).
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
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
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
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `emitter traversal exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `emitter traversal exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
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
  // Bound the own-key count BEFORE any per-key work.
  if (keys.length > MAX_OBJECT_FIELDS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `object at ${path} has ${keys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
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

/**
 * Structural AST gate over OWN property descriptors only: an inherited
 * getter is never invoked, and an unexpected prototype is refused outright.
 */
function hasOwnAstStructure(ast: object): boolean {
  const proto = Object.getPrototypeOf(ast);
  if (proto !== Object.prototype && proto !== null) return false;
  const read = (key: string): unknown => {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(ast, key);
    } catch {
      return undefined;
    }
    if (!desc || "get" in desc || "set" in desc) return undefined;
    return desc.value;
  };
  const access = read("access");
  return (
    read("schema_version") === "1.0" &&
    access !== undefined &&
    access !== null &&
    Array.isArray(read("entities")) &&
    Array.isArray(read("links")) &&
    Array.isArray(read("kinetic_actions"))
  );
}

// ---------------------------------------------------------------------------
// Descriptor compilation
// ---------------------------------------------------------------------------

/** Validate one payload property: supported type, non-empty enum for `enum`. */
function checkPayloadProperty(prop: OntologyProperty, path: string): void {
  const type = prop?.type;
  if (typeof type !== "string" || !SUPPORTED_TYPES.has(type)) {
    throw new OntologyCodecError(
      "UNSUPPORTED_TYPE",
      path,
      `property type "${safeEcho(String(type))}" at ${path} is not supported`,
    );
  }
  if (type === "enum") {
    const values = prop.enum_values;
    if (!Array.isArray(values) || values.length === 0) {
      throw new OntologyCodecError(
        "UNSUPPORTED_TYPE",
        path,
        `enum property at ${path} must declare a non-empty enum_values list`,
      );
    }
  }
}

/** Validate one invariant: scope/field/op present and valid, value present. */
function checkInvariant(invariant: unknown, path: string): void {
  if (invariant === null || typeof invariant !== "object") {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `invariant at ${path} must be an object`,
    );
  }
  const scope = ownValue(invariant, "scope", `${path}.scope`);
  if (typeof scope !== "string" || !INVARIANT_SCOPES.has(scope)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.scope`,
      `invariant scope "${safeEcho(String(scope))}" at ${path}.scope is not one of entity|target`,
    );
  }
  const field = ownValue(invariant, "field", `${path}.field`);
  if (typeof field !== "string" || field.length === 0) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.field`,
      `invariant field at ${path}.field must be a non-empty string`,
    );
  }
  const op = ownValue(invariant, "op", `${path}.op`);
  if (typeof op !== "string" || !INVARIANT_OPS.has(op)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.op`,
      `invariant op "${safeEcho(String(op))}" at ${path}.op is not a supported operator`,
    );
  }
  const value = ownValue(invariant, "value", `${path}.value`);
  let valid: boolean;
  if (Array.isArray(value)) {
    // `in` values: a DENSE array whose every element is a string or a finite
    // number; an EMPTY array is accepted (the decoder accepts it too).
    // Descriptor-driven element walk (same loop style as the serialiser):
    // read each index by own descriptor — never calling a method of the
    // input — refusing accessors and holes, and checking each element's type.
    let dense = true;
    for (let i = 0; i < value.length; i++) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, i);
      } catch {
        dense = false;
        break;
      }
      if (!desc || "get" in desc || "set" in desc) {
        dense = false;
        break;
      }
      const item: unknown = desc.value;
      if (
        typeof item !== "string" &&
        !(typeof item === "number" && Number.isFinite(item))
      ) {
        dense = false;
        break;
      }
    }
    valid = dense;
  } else {
    valid =
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean";
  }
  if (!valid) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      `${path}.value`,
      `invariant value at ${path}.value is not a string, finite number, boolean, or dense list of strings and finite numbers`,
    );
  }
}

/** Build the payload inputSchema for one kinetic action. */
function buildKineticInputSchema(
  payload: Readonly<Record<string, OntologyProperty>>,
  path: string,
): McpKineticToolInputSchema {
  const keys = Object.keys(payload);
  if (keys.length > MAX_FIELDS_PER_ENTITY) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      `${path}.payload`,
      `kinetic action at ${path} has ${keys.length} payload properties, exceeding MAX_FIELDS_PER_ENTITY (${MAX_FIELDS_PER_ENTITY})`,
    );
  }
  const properties: Record<string, McpReadToolPropertySchema> = {};
  for (const key of keys.sort(compareCodePoint)) {
    const prop = payload[key];
    const propPath = `${path}.payload.${key}`;
    checkPayloadProperty(prop, propPath);
    const schema: {
      type: McpReadToolPropertySchema["type"];
      format?: "uuid";
      enum?: readonly string[];
      description?: string;
    } = { type: prop.type };
    if (prop.type === "uuid") {
      schema.format = "uuid";
    }
    if (prop.type === "enum") {
      schema.enum = Object.freeze(
        [...(prop.enum_values as readonly string[])].sort(compareCodePoint),
      );
    }
    if (prop.description !== undefined) {
      schema.description = prop.description;
    }
    properties[key] = Object.freeze(schema);
  }
  return Object.freeze({
    type: "object",
    additionalProperties: false,
    properties: Object.freeze(properties),
    required: Object.freeze(keys.sort(compareCodePoint)),
  });
}

/** Validate and freeze one invariant as an executable invariant record. */
function toKineticInvariant(
  invariant: OntologyInvariant,
  path: string,
): McpKineticToolInvariant {
  checkInvariant(invariant, path);
  const value = invariant.value;
  return Object.freeze({
    scope: invariant.scope,
    field: invariant.field,
    op: invariant.op,
    value: Array.isArray(value)
      ? Object.freeze([...value])
      : (value as McpKineticToolInvariant["value"]),
  });
}

/**
 * Compile a validated ontology document into deterministic, byte-stable
 * kinetic MCP tool descriptors, one per kinetic action, sorted by `name` via
 * `compareCodePoint`. Every failure path returns `err(OntologyCodecError)`
 * — never throws, never treats an unknown state as success.
 *
 * Pure: no Node, filesystem, network, or MCP server runtime access.
 */
export function compileMcpKineticTools(
  doc: Validated<OntologyDocument>,
  options: McpKineticToolTargetOptions,
): Result<readonly McpKineticToolDescriptor[], OntologyCodecError> {
  try {
    return ok(buildMcpKineticTools(doc, options));
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        `compilation refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

function buildMcpKineticTools(
  doc: Validated<OntologyDocument>,
  options: McpKineticToolTargetOptions,
): readonly McpKineticToolDescriptor[] {
  // 0. Fail closed on a hostile options bag (descriptor-only reads) and on
  //    the "read-only" profile — direct kinetic emitters never run under it.
  const validated = validateMcpToolOptions(options, "options");
  if (!validated.success) throw validated.error;
  if (validated.value.profile === "read-only") {
    throw new OntologyCodecError(
      "UNSUPPORTED_TYPE",
      "options.profile",
      'kinetic tool emission is refused under the "read-only" profile',
    );
  }
  const isProxy = validated.value.isProxy;

  // 1. Fail-closed Proxy gate over the WHOLE tree BEFORE any reflection.
  const state: WalkState = { nodes: 0 };
  assertNotHostile(doc, "ontology", isProxy, state, 0);

  // 2. Verify the validatedBrand symbol via its own-property descriptor.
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

  // 3. Unwrap via the descriptor, then check the required AST structure
  //    through OWN property descriptors.
  const ast = ownValue(doc, "value", "ontology") as OntologyDocument;
  if (!ast || typeof ast !== "object" || !hasOwnAstStructure(ast)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      "ontology",
      "the validated AST is missing required structural fields (access, entities, links, kinetic_actions) or has an invalid schema_version",
    );
  }

  // 4. Canonical normalisation (throws OntologyCodecError on bounds /
  //    hostile shapes; caught by compileMcpKineticTools and returned as err).
  const normalized = normalizeOntologyAst(doc);

  // 5. Unwrap the normalised wrapper through its descriptor.
  const canonical = ownValue(
    normalized as unknown as object,
    "value",
    "ontology.normalized",
  ) as OntologyDocument;
  if (canonical.kinetic_actions.length > MAX_ACTIONS) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.kinetic_actions",
      `document has ${canonical.kinetic_actions.length} kinetic actions, exceeding MAX_ACTIONS (${MAX_ACTIONS})`,
    );
  }

  const entityNames = new Set<string>(
    canonical.entities.map((entity) => entity.name),
  );
  const roleNames = new Set<string>(Object.keys(canonical.access.roles));

  // 6. Per-action validation + descriptor compilation.
  const descriptors: McpKineticToolDescriptor[] = [];
  const toolNames = new Set<string>();
  for (const action of canonical.kinetic_actions) {
    const path = `kinetic_actions[${action.name}]`;
    if (!IDENTIFIER_RE.test(action.name)) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        `${path}.name`,
        `kinetic action name "${safeEcho(action.name)}" is not a valid identifier`,
      );
    }
    const toolName = snakeCase(action.name);
    if (toolNames.has(toolName)) {
      throw new OntologyCodecError(
        "DUPLICATE_NAME",
        `${path}.name`,
        `kinetic action "${safeEcho(action.name)}" produces the tool name "${toolName}" which collides with another action's tool name`,
      );
    }
    toolNames.add(toolName);
    if (!entityNames.has(action.target)) {
      throw new OntologyCodecError(
        "UNKNOWN_ENTITY",
        `${path}.target`,
        `kinetic action "${safeEcho(action.name)}" targets "${safeEcho(action.target)}" which is not a declared entity`,
      );
    }
    const allowedRoles = [...action.allowed_roles].sort(compareCodePoint);
    if (allowedRoles.length > MAX_ALLOWED_ROLES) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `${path}.allowed_roles`,
        `kinetic action "${safeEcho(action.name)}" has ${allowedRoles.length} allowed roles, exceeding MAX_ALLOWED_ROLES (${MAX_ALLOWED_ROLES})`,
      );
    }
    for (const role of allowedRoles) {
      if (!roleNames.has(role)) {
        throw new OntologyCodecError(
          "UNKNOWN_ROLE",
          `${path}.allowed_roles`,
          `kinetic action "${safeEcho(action.name)}" allows role "${safeEcho(role)}" which is not declared in access.roles`,
        );
      }
    }
    const approvalRequired =
      action.requires_approval === undefined ? true : action.requires_approval;
    if (action.invariants.length > MAX_INVARIANTS) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `${path}.invariants`,
        `kinetic action "${safeEcho(action.name)}" has ${action.invariants.length} invariants, exceeding MAX_INVARIANTS (${MAX_INVARIANTS})`,
      );
    }
    const invariants = action.invariants.map((invariant, i) =>
      toKineticInvariant(invariant, `${path}.invariants[${i}]`),
    );
    // Keys are inserted in code-point order so the serialisation is
    // byte-stable without a key-sorting pass.
    descriptors.push(
      Object.freeze({
        allowedRoles: Object.freeze(allowedRoles),
        approvalGate: Object.freeze({
          allowedRoles: Object.freeze(allowedRoles),
          required: approvalRequired,
        }),
        boundedContext: action.bounded_context,
        description: `Kinetic action ${action.name} targeting ${action.target}. ${approvalRequired ? "Human approval is required before execution." : "Runs without human approval."} Supply every payload property.`,
        invariants: Object.freeze(invariants),
        inputSchema: buildKineticInputSchema(action.payload, path),
        name: toolName,
        readOnly: false as const,
        target: action.target,
      }),
    );
  }

  return Object.freeze(
    descriptors
      .slice()
      .sort((a, b) => compareCodePoint(a.name, b.name))
      .map((d) => Object.freeze(d)),
  );
}

// ---------------------------------------------------------------------------
// Deterministic pretty JSON (own-descriptor reads only)
// ---------------------------------------------------------------------------

interface JsonState {
  nodes: number;
}

/**
 * Deterministic, pretty-printed JSON for TRUSTED descriptor graphs (and
 * hostile-input-safe for anything else): object keys are recursively emitted
 * in code-point order (arrays keep their order), with a 2-space indent.
 * Reads go through OWN property descriptors only — never `Object.entries`
 * or `Object.keys` on untrusted objects — and every node is gated with the
 * injected `isProxy` detector BEFORE reflection. Accessors, proxies,
 * prototype-polluting keys, non-finite numbers, and undefined/function/
 * symbol leaves are refused; the function never throws.
 */
export function deterministicKineticToolJson(
  value: unknown,
  options: McpKineticToolTargetOptions,
): Result<string, OntologyCodecError> {
  try {
    const validated = validateMcpToolOptions(options, "options");
    if (!validated.success) return validated;
    // The "read-only" profile is refused on direct kinetic serialisation too.
    if (validated.value.profile === "read-only") {
      return err(
        new OntologyCodecError(
          "UNSUPPORTED_TYPE",
          "options.profile",
          'kinetic tool JSON serialisation is refused under the "read-only" profile',
        ),
      );
    }
    const state: JsonState = { nodes: 0 };
    return ok(
      stringifySorted(value, 0, validated.value.isProxy, state, "value"),
    );
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "value",
        `serialisation refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
      ),
    );
  }
}

function gate(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector,
  state: JsonState,
  depth: number,
): void {
  if (typeof isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      path,
      `no proxy detector supplied; refusing an object at ${path}`,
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
  state.nodes += 1;
  if (state.nodes > MAX_SERIALIZE_NODES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `serialisation exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  if (depth > MAX_SERIALIZE_DEPTH) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      path,
      `serialisation exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH}) at ${path}`,
    );
  }
}

function stringifySorted(
  value: unknown,
  depth: number,
  isProxy: IsProxyDetector,
  state: JsonState,
  path: string,
): string {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    gate(value, path, isProxy, state, depth);
    // Descriptor-driven array walk: read the own `length` data descriptor and
    // each own index by descriptor — refusing accessors, holes, and extra own
    // keys (fail closed, exactly like the object branch below).
    let lengthDesc: PropertyDescriptor | undefined;
    try {
      lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "length" of ${path}`,
      );
    }
    if (!lengthDesc || "get" in lengthDesc || "set" in lengthDesc) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing an array whose "length" at ${path} is not an own data property`,
      );
    }
    const rawLength = lengthDesc.value;
    if (
      typeof rawLength !== "number" ||
      !Number.isInteger(rawLength) ||
      rawLength < 0
    ) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing an array whose "length" at ${path} is not a non-negative integer`,
      );
    }
    const length = rawLength;
    let keys: Array<string | symbol>;
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while enumerating the own keys of ${path}`,
      );
    }
    for (const key of keys) {
      if (typeof key !== "string") {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing extra own symbol key "${safeEcho(String(key))}" on the array at ${path}`,
        );
      }
      if (key === "length") continue;
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing extra own key "${safeEcho(key)}" on the array at ${path}`,
        );
      }
    }
    // An empty array is only accepted once its own keys are proven clean —
    // an empty array with an extra own key (own `__proto__` or an own symbol
    // key) is refused above.
    if (length === 0) return "[]";
    const items: string[] = [];
    for (let i = 0; i < length; i++) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, i);
      } catch {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading index ${i} of ${path}`,
        );
      }
      if (!desc) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing a hole at index ${i} of the sparse array at ${path}`,
        );
      }
      if ("get" in desc || "set" in desc) {
        throw new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing accessor index ${i} at ${path} (getters are never invoked)`,
        );
      }
      items.push(
        stringifySorted(desc.value, depth + 1, isProxy, state, `${path}[${i}]`),
      );
    }
    const indent = "  ".repeat(depth);
    const childIndent = "  ".repeat(depth + 1);
    return `[\n${items.map((item) => `${childIndent}${item}`).join(",\n")}\n${indent}]`;
  }
  if (typeof value === "object") {
    gate(value, path, isProxy, state, depth);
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
    // Bound the own-key count BEFORE any per-key work.
    if (keys.length > MAX_OBJECT_FIELDS) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `object at ${path} has ${keys.length} own keys, exceeding MAX_OBJECT_FIELDS (${MAX_OBJECT_FIELDS})`,
      );
    }
    const entries: [string, unknown][] = [];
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
      entries.push([key, desc.value]);
    }
    entries.sort(([a], [b]) => compareCodePoint(a, b));
    if (entries.length === 0) return "{}";
    const indent = "  ".repeat(depth);
    const childIndent = "  ".repeat(depth + 1);
    const fields = entries.map(
      ([key, item]) =>
        `${childIndent}${JSON.stringify(key)}: ${stringifySorted(item, depth + 1, isProxy, state, `${path}.${key}`)}`,
    );
    return `{\n${fields.join(",\n")}\n${indent}}`;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing a non-finite number at ${path}`,
      );
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  throw new OntologyCodecError(
    "HOSTILE_INPUT",
    path,
    `refusing an unsupported leaf (${safeEcho(typeof value)}) at ${path}`,
  );
}

// ---------------------------------------------------------------------------
// Target emitter
// ---------------------------------------------------------------------------

/** MCP kinetic tool target emitter (fail-closed, byte-stable). */
export class McpKineticToolEmitter implements TargetEmitterPort {
  readonly targetId = "mcp-kinetic-tools";
  // Stored as-is; NO property of `options` is read here, so a hostile
  // options bag (Proxy, throwing getters) can never throw at construction.
  private readonly rawOptions: McpKineticToolTargetOptions;

  constructor(options: McpKineticToolTargetOptions) {
    this.rawOptions = options;
  }

  emit(doc: Validated<OntologyDocument>): Result<readonly EmittedFile[]> {
    const descriptors = compileMcpKineticTools(doc, this.rawOptions);
    if (!descriptors.success) return descriptors;
    const json = deterministicKineticToolJson(
      descriptors.value,
      this.rawOptions,
    );
    if (!json.success) return json;
    return ok([
      {
        path: "mcp-kinetic-tools.json",
        content: `${json.value}\n`,
      },
    ]);
  }
}

/** Factory: constructs the MCP kinetic tool emitter (isProxy is required). */
export function createMcpKineticToolEmitter(
  options: McpKineticToolTargetOptions,
): TargetEmitterPort {
  return new McpKineticToolEmitter(options);
}
