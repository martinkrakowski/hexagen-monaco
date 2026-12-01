// packages/ontology/src/core/McpToolTarget.ts
//
// Composite MCP tool target: composes the read and kinetic tool emitters into
// a single deterministic emission. `profile: "read-only"` composes ONLY the
// read emitter, so no kinetic tools, work orders, or approval-gate artefacts
// are ever emitted, even when the ontology contains `kinetic_actions`.
//
// Like the individual emitters, this composer NEVER throws: every refusal is
// a typed `Result<..., OntologyCodecError>` — fail closed. Zero `node:*`
// imports; fully pure and environment-agnostic.

import { compareCodePoint } from "./OntologyCodec.js";
import {
  type IsProxyDetector,
  type OntologyCodecError,
  OntologyCodecError as OntologyCodecErrorCtor,
  type OntologyDocument,
  type Result,
  err,
  ok,
  type Validated,
} from "./OntologyAst.js";
import { createMcpReadToolEmitter } from "./McpReadToolTarget.js";
import { createMcpKineticToolEmitter } from "./McpKineticToolTarget.js";
import type { EmittedFile, TargetEmitterPort } from "./TargetEmitterPort.js";

/** Emission profile: `"default"` emits read + kinetic tools; `"read-only"`
 * emits only read tools and suppresses every kinetic / approval artefact. */
export type McpToolProfile = "default" | "read-only";

/** Options for the composite MCP tool emitter — `isProxy` is REQUIRED. */
export interface McpToolTargetOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); never optional. */
  readonly isProxy: IsProxyDetector;
  /** Emission profile; omitted defaults to `"default"`. */
  readonly profile?: McpToolProfile;
}

/** Describe a thrown value without ever throwing (a trap may throw anything). */
function describeCause(cause: unknown): string {
  try {
    return String(cause instanceof Error ? cause.message : cause);
  } catch {
    return "unprintable error";
  }
}

const POLLUTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** The only own keys an options bag may carry; anything else is refused. */
const KNOWN_OPTION_KEYS: ReadonlySet<string> = new Set(["isProxy", "profile"]);

/**
 * Validate the injected `options` bag of the composite entry point: the bag
 * must be a plain non-null object, its fields are read through own
 * descriptors only (accessors and throwing reflection are refused), the
 * injected `isProxy` port must be a function, and `profile` — when present —
 * must be a known profile value. Descriptor-only: getters are never invoked.
 */
export function validateMcpToolOptions(
  options: unknown,
  path: string,
): Result<
  { readonly isProxy: IsProxyDetector; readonly profile: McpToolProfile },
  OntologyCodecError
> {
  // The whole shape probe — including `typeof` and `Array.isArray` — is
  // wrapped: a REVOKED Proxy throws a native TypeError on ANY operation. Such an options bag is refused as HOSTILE_INPUT at `path`.
  try {
    if (
      options === undefined ||
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      return err(
        new OntologyCodecErrorCtor(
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
      new OntologyCodecErrorCtor(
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
        new OntologyCodecErrorCtor(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "${key}" at ${path}: ${describeCause(cause)}`,
        ),
      );
    }
    if (desc === undefined) return ok(undefined);
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecErrorCtor(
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
      new OntologyCodecErrorCtor(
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
      new OntologyCodecErrorCtor(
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
        new OntologyCodecErrorCtor(
          "HOSTILE_INPUT",
          path,
          `${path} must be a plain object (own prototype is not Object.prototype)`,
        ),
      );
    }
  } catch (cause) {
    return err(
      new OntologyCodecErrorCtor(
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
      new OntologyCodecErrorCtor(
        "HOSTILE_INPUT",
        path,
        `reflection threw while listing own keys at ${path}: ${describeCause(cause)}`,
      ),
    );
  }
  for (const key of ownKeys) {
    if (typeof key === "string" && POLLUTING_KEYS.has(key)) {
      return err(
        new OntologyCodecErrorCtor(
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
        new OntologyCodecErrorCtor(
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
      new OntologyCodecErrorCtor(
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

/**
 * Compose the MCP tool emission for a VALIDATED ontology. With the default
 * profile the output is byte-identical to concatenating the individual read
 * and kinetic emitters' outputs; with `"read-only"` only the read tools are
 * emitted. Files are sorted by `path` with `compareCodePoint`.
 */
export function compileMcpTools(
  doc: Validated<OntologyDocument>,
  options: McpToolTargetOptions,
): Result<readonly EmittedFile[], OntologyCodecError> {
  const validated = validateMcpToolOptions(options, "options");
  if (!validated.success) return validated;
  const { isProxy, profile } = validated.value;

  let readResult: Result<readonly EmittedFile[], OntologyCodecError>;
  try {
    readResult = createMcpReadToolEmitter({ isProxy }).emit(doc);
  } catch (cause) {
    return err(
      new OntologyCodecErrorCtor(
        "HOSTILE_INPUT",
        "ontology",
        `read tool emission refused: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      ),
    );
  }
  if (!readResult.success) return readResult;

  if (profile === "read-only") {
    return ok(
      Object.freeze(
        [...readResult.value].sort((a, b) => compareCodePoint(a.path, b.path)),
      ),
    );
  }

  let kineticResult: Result<readonly EmittedFile[], OntologyCodecError>;
  try {
    kineticResult = createMcpKineticToolEmitter({ isProxy }).emit(doc);
  } catch (cause) {
    return err(
      new OntologyCodecErrorCtor(
        "HOSTILE_INPUT",
        "ontology",
        `kinetic tool emission refused: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      ),
    );
  }
  if (!kineticResult.success) return kineticResult;

  const files = [...readResult.value, ...kineticResult.value].sort((a, b) =>
    compareCodePoint(a.path, b.path),
  );
  return ok(Object.freeze(files));
}

/** Composite MCP tool target emitter (fail-closed, byte-stable). */
export class McpToolEmitter implements TargetEmitterPort {
  readonly targetId = "mcp-tools";
  // Stored as-is; NO property of `options` is read here, so a hostile
  // options bag (Proxy, throwing getters) can never throw at construction.
  private readonly rawOptions: McpToolTargetOptions;

  constructor(options: McpToolTargetOptions) {
    this.rawOptions = options;
  }

  emit(
    doc: Validated<OntologyDocument>,
  ): Result<readonly EmittedFile[], OntologyCodecError> {
    return compileMcpTools(doc, this.rawOptions);
  }
}

/** Factory: constructs the composite MCP tool emitter (isProxy is required). */
export function createMcpToolEmitter(
  options: McpToolTargetOptions,
): TargetEmitterPort {
  return new McpToolEmitter(options);
}
