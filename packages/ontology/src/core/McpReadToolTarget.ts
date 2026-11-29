// packages/ontology/src/core/McpReadToolTarget.ts
//
// HXO5: MCP read tool descriptors. Compiles a Validated<OntologyDocument>
// into deterministic, byte-stable read-only MCP tool descriptors per entity
// (name, description, JSON inputSchema, role gating from access.roles, and
// provenance citation fields) and implements TargetEmitterPort with
// targetId "mcp-read-tools", emitting mcp-read-tools.json.
//
// Environment-agnostic: ZERO node:*, filesystem, network, or MCP server
// runtime imports live here. Like the PostgreSQL emitter, the walker gates
// EVERY object with the injected `isProxy` detector BEFORE any reflection
// (descriptor reads, Array.isArray, own-key enumeration), and every failure
// path returns `err(OntologyCodecError)` — never throws and never treats an
// unknown state as success.
//
// Determinism: entities are iterated in the canonical (code-point sorted)
// order produced by `normalizeOntologyAst`, all output lists are sorted with
// `compareCodePoint`, and `deterministicPrettyJson` stringifies with
// recursively sorted object keys — two input documents that differ only in
// key/array order emit byte-identical files.

import type {
  IsProxyDetector,
  OntologyDocument,
  OntologyEntity,
  OntologyProperty,
  Result,
  Validated,
} from "./OntologyAst.js";
import { err, ok, OntologyCodecError, validatedBrand } from "./OntologyAst.js";
import {
  MAX_ENTITIES,
  MAX_ENUM_VALUES,
  MAX_FIELDS_PER_ENTITY,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  normalizeOntologyAst,
  safeEcho,
} from "./OntologyCodec.js";
import type { EmittedFile, TargetEmitterPort } from "./TargetEmitterPort.js";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/** Options for `createMcpReadToolEmitter` — `isProxy` is REQUIRED. */
export interface McpReadToolTargetOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
}

/** JSON Schema for one entity property filter. */
export interface McpReadToolPropertySchema {
  readonly type: "string" | "uuid" | "number" | "boolean" | "enum";
  readonly format?: "uuid";
  readonly enum?: readonly string[];
  readonly description?: string;
}

/** JSON Schema object for the read tool's arguments. */
export interface McpReadToolInputSchema {
  readonly type: "object";
  readonly additionalProperties: false;
  readonly properties: Readonly<{
    filters: Readonly<{
      type: "object";
      readonly additionalProperties: false;
      readonly properties: Readonly<Record<string, McpReadToolPropertySchema>>;
      readonly required: readonly string[];
    }>;
    limit: Readonly<{
      type: "integer";
      readonly minimum: 1;
      readonly maximum: 100;
    }>;
    offset: Readonly<{
      type: "integer";
      readonly minimum: 0;
    }>;
  }>;
  readonly required: readonly string[];
}

/**
 * One read-only MCP tool descriptor. Every field is deterministic; the JSON
 * serialisation is byte-stable via `deterministicPrettyJson`.
 */
export interface McpReadToolDescriptor {
  /** `"read_" + snakeCase(entity.name)` — e.g. `read_customer`. */
  readonly name: string;
  /** Deterministic read-only description. */
  readonly description: string;
  readonly readOnly: true;
  readonly entity: string;
  readonly boundedContext: string | null;
  readonly sensitivityGroup: string;
  /** Roles whose sensitivity-group list grants this entity, code-point sorted. */
  readonly allowedRoles: readonly string[];
  /** Provenance citations, code-point sorted. */
  readonly provenance: readonly string[];
  /** Provenance citation fields (D3 / reserved system columns). */
  readonly provenanceFields: readonly [
    "source_system",
    "source_record_id",
    "source_location",
  ];
  readonly inputSchema: McpReadToolInputSchema;
}

// ---------------------------------------------------------------------------
// Reserved columns + naming
// ---------------------------------------------------------------------------

/** Reserved system columns no declared property may collide with (D3). */
const RESERVED_COLUMNS: ReadonlySet<string> = new Set([
  "tenant_id",
  "source_system",
  "source_record_id",
  "source_location",
]);

const SUPPORTED_TYPES: ReadonlySet<string> = new Set([
  "string",
  "uuid",
  "number",
  "boolean",
  "enum",
]);

/** Ontology names must be safe in code, SQL and URLs. */
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** snake_case for tool names: `UserProfile` and `user_profile` collide. */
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
  // Bound the own-key count BEFORE any per-key work (review addendum).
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

/** Validate one property: supported type, and a non-empty enum for `enum`. */
function checkProperty(prop: OntologyProperty, path: string): void {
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

/** Build the nested-filters inputSchema for one entity. */
function buildInputSchema(
  entity: OntologyEntity,
  path: string,
): McpReadToolInputSchema {
  const filters: Record<string, McpReadToolPropertySchema> = {};
  for (const key of Object.keys(entity.properties).sort(compareCodePoint)) {
    const prop = entity.properties[key];
    const propPath = `${path}.properties.${key}`;
    checkProperty(prop, propPath);
    const schema: {
      type: McpReadToolPropertySchema["type"];
      format?: "uuid";
      enum?: string[];
      description?: string;
    } = { type: prop.type };
    if (prop.type === "uuid") {
      schema.format = "uuid";
    }
    if (prop.type === "enum") {
      schema.enum = [...(prop.enum_values as readonly string[])].sort(
        compareCodePoint,
      );
    }
    if (prop.description !== undefined) {
      schema.description = prop.description;
    }
    filters[key] = Object.freeze(schema);
  }
  const inputSchema: McpReadToolInputSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      filters: {
        type: "object",
        additionalProperties: false,
        properties: Object.freeze(filters),
        required: [],
      },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      offset: { type: "integer", minimum: 0 },
    },
    required: [],
  };
  return inputSchema;
}

/**
 * Compile a validated ontology document into deterministic, byte-stable
 * read-only MCP tool descriptors, one per entity, sorted by `name` via
 * `compareCodePoint`. Every failure path returns `err(OntologyCodecError)`
 * — never throws, never treats an unknown state as success.
 *
 * Pure: no Node, filesystem, network, or MCP server runtime access.
 */
export function compileMcpReadTools(
  doc: Validated<OntologyDocument>,
  options: McpReadToolTargetOptions,
): Result<readonly McpReadToolDescriptor[], OntologyCodecError> {
  try {
    return ok(buildMcpReadTools(doc, options));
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

function buildMcpReadTools(
  doc: Validated<OntologyDocument>,
  options: McpReadToolTargetOptions,
): readonly McpReadToolDescriptor[] {
  // 0. Fail closed on a missing / non-function / throwing detector.
  const isProxy = options?.isProxy;
  if (typeof isProxy !== "function") {
    throw new OntologyCodecError(
      "HOSTILE_INPUT",
      "ontology",
      "no proxy detector supplied; refusing the document",
    );
  }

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
  //    through OWN property descriptors — an inherited getter is never
  //    invoked and an unexpected prototype is refused outright.
  const ast = ownValue(doc, "value", "ontology") as OntologyDocument;
  if (!ast || typeof ast !== "object" || !hasOwnAstStructure(ast)) {
    throw new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      "ontology",
      "the validated AST is missing required structural fields (access, entities, links, kinetic_actions) or has an invalid schema_version",
    );
  }

  // 4. Canonical normalisation (throws OntologyCodecError on bounds /
  //    hostile shapes; caught by compileMcpReadTools and returned as err).
  const normalized = normalizeOntologyAst(doc);

  // 5. Unwrap the normalised wrapper through its descriptor.
  const canonical = ownValue(
    normalized as unknown as object,
    "value",
    "ontology.normalized",
  ) as OntologyDocument;
  if (canonical.entities.length > MAX_ENTITIES) {
    throw new OntologyCodecError(
      "BOUNDS_EXCEEDED",
      "ontology.entities",
      `document has ${canonical.entities.length} entities, exceeding MAX_ENTITIES (${MAX_ENTITIES})`,
    );
  }

  // 6. Role gating map: role -> sensitivity groups (already code-point
  //    sorted by the normaliser).
  const roleGroups = canonical.access.roles;

  // 7. Per-entity validation + descriptor compilation.
  const descriptors: McpReadToolDescriptor[] = [];
  const toolNames = new Set<string>();
  for (const entity of canonical.entities) {
    const path = `entities[${entity.name}]`;
    if (!IDENTIFIER_RE.test(entity.name)) {
      throw new OntologyCodecError(
        "INVALID_IDENTIFIER",
        `${path}.name`,
        `entity name "${safeEcho(entity.name)}" is not a valid identifier`,
      );
    }
    const propKeys = Object.keys(entity.properties);
    if (propKeys.length > MAX_FIELDS_PER_ENTITY) {
      throw new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `${path}.properties`,
        `entity "${safeEcho(entity.name)}" has ${propKeys.length} properties, exceeding MAX_FIELDS_PER_ENTITY (${MAX_FIELDS_PER_ENTITY})`,
      );
    }
    for (const key of propKeys) {
      if (RESERVED_COLUMNS.has(key)) {
        throw new OntologyCodecError(
          "DUPLICATE_NAME",
          `${path}.properties.${key}`,
          `property "${safeEcho(key)}" of entity "${safeEcho(entity.name)}" collides with the reserved system column "${key}"`,
        );
      }
    }
    // Role gating: the entity must be readable by at least one role.
    const allowedRoles = Object.keys(roleGroups)
      .filter((role) =>
        (roleGroups[role] ?? []).includes(entity.sensitivity_group),
      )
      .sort(compareCodePoint);
    if (allowedRoles.length === 0) {
      throw new OntologyCodecError(
        "UNREADABLE_SENSITIVITY_GROUP",
        `${path}.sensitivity_group`,
        `entity "${safeEcho(entity.name)}" has sensitivity_group "${safeEcho(entity.sensitivity_group)}" which no role in access.roles grants`,
      );
    }
    const toolName = `read_${snakeCase(entity.name)}`;
    if (toolNames.has(toolName)) {
      throw new OntologyCodecError(
        "DUPLICATE_NAME",
        `${path}.name`,
        `entity "${safeEcho(entity.name)}" produces the tool name "${toolName}" which collides with another entity's tool name`,
      );
    }
    toolNames.add(toolName);
    // Keys are inserted in code-point order so the serialisation is
    // byte-stable without a key-sorting pass.
    descriptors.push(
      Object.freeze({
        allowedRoles: Object.freeze(allowedRoles),
        boundedContext: entity.bounded_context ?? null,
        description: `Read-only query access to ${entity.name} records. Filter by declared properties under "filters"; paginate with "limit" and "offset".`,
        entity: entity.name,
        inputSchema: buildInputSchema(entity, path),
        name: toolName,
        provenance: Object.freeze(
          [...(entity.provenance ?? [])].sort(compareCodePoint),
        ),
        provenanceFields: Object.freeze([
          "source_system",
          "source_record_id",
          "source_location",
        ]) as McpReadToolDescriptor["provenanceFields"],
        readOnly: true as const,
        sensitivityGroup: entity.sensitivity_group,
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
// Deterministic pretty JSON
// ---------------------------------------------------------------------------

/**
 * Deterministic, pretty-printed JSON: object keys are recursively emitted in
 * code-point order (arrays keep their order), with a 2-space indent. The
 * output is byte-stable for a canonically normalised AST regardless of the
 * input's declaration order.
 */
export function deterministicPrettyJson(value: unknown): string {
  return stringifySorted(value, 0);
}

function stringifySorted(value: unknown, depth: number): string {
  const indent = "  ".repeat(depth);
  const childIndent = "  ".repeat(depth + 1);
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => stringifySorted(item, depth + 1));
    return `[\n${items.map((item) => `${childIndent}${item}`).join(",\n")}\n${indent}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([a], [b]) => compareCodePoint(a, b),
    );
    if (entries.length === 0) return "{}";
    const fields = entries.map(
      ([key, item]) =>
        `${childIndent}${JSON.stringify(key)}: ${stringifySorted(item, depth + 1)}`,
    );
    return `{\n${fields.join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Target emitter
// ---------------------------------------------------------------------------

/** MCP read tool target emitter (fail-closed, byte-stable). */
export class McpReadToolEmitter implements TargetEmitterPort {
  readonly targetId = "mcp-read-tools";
  private readonly isProxy: IsProxyDetector;

  constructor(options: McpReadToolTargetOptions) {
    // Stored as-is; a missing/non-function detector is refused per-emit
    // (fail closed) rather than at construction time.
    this.isProxy = options?.isProxy as IsProxyDetector;
  }

  emit(doc: Validated<OntologyDocument>): Result<readonly EmittedFile[]> {
    try {
      return ok(this.build(doc));
    } catch (cause) {
      if (cause instanceof OntologyCodecError) return err(cause);
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "ontology",
          `emission refused: ${safeEcho(cause instanceof Error ? cause.message : cause)}`,
        ),
      );
    }
  }

  private build(doc: Validated<OntologyDocument>): readonly EmittedFile[] {
    const descriptors = buildMcpReadTools(doc, { isProxy: this.isProxy });
    return [
      {
        path: "mcp-read-tools.json",
        content: `${deterministicPrettyJson(descriptors)}\n`,
      },
    ];
  }
}

/** Factory: constructs the MCP read tool emitter (isProxy is required). */
export function createMcpReadToolEmitter(
  options: McpReadToolTargetOptions,
): TargetEmitterPort {
  return new McpReadToolEmitter(options);
}
