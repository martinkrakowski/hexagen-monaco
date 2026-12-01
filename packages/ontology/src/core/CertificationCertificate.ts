// packages/ontology/src/core/CertificationCertificate.ts
//
// HXO18: re-checkable certification certificates and an offline verifier for
// certified ontology elements (entity / property / link / action, per HXO11
// with HXO13 structured_provenance).
//
// TRUST MODEL (binding): a `valid` verification result means ONLY that the
// certificate is structurally valid and internally consistent under the
// caller-supplied digest and the checks the certificate carries. It does NOT
// establish issuer authenticity, tamper resistance, or cryptographic
// attestation — there is no signing key and no signature in this slice, and
// `DigestFn` is caller-injected (an editor can rewrite a certificate and
// recompute its digest). Consumers MUST NOT use `valid` as an authorization
// or trust decision.
//
// Verification requires EXACTLY ONE record for each built-in check
// (`element_certified`, `schema_integrity`, `provenance_present`); missing,
// duplicate, or unexpected records are rejected as `invalid`. An empty or
// incomplete check set is never treated as passing.
//
// Zero `node:*`, filesystem, or network imports: this module is pure domain
// logic over the already-validated AST. No exported function throws — every
// refusal is a `Result<T, OntologyCodecError>`.

import {
  err,
  isValidated,
  ok,
  OntologyCodecError,
  validatedBrand,
  type IsProxyDetector,
  type OntologyCertificationStatus,
  type OntologyDocument,
  type OntologyEntity,
  type OntologyKineticAction,
  type OntologyLink,
  type OntologyProperty,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  normalizeOntologyAst,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readIdentifier,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
  serializeOntologyAst,
} from "./OntologyCodec.js";
import { refusePollutingOwnKeys } from "./LinkProposals.js";
import { effectiveCertificationStatus } from "./OntologyCertification.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Constants & bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of check records a certificate may carry. */
export const MAX_CERTIFICATE_CHECKS = 16;

/** Wall-clock budget for a certificate operation (issue or verify). */
export const MAX_CERTIFICATE_BUDGET_MS = 2_000;

/** Longest digest string accepted anywhere in a certificate. */
export const MAX_DIGEST_LENGTH = 128;

/** The built-in check names, already in `compareCodePoint` order. */
const BUILT_IN_CHECK_NAMES = [
  "element_certified",
  "provenance_present",
  "schema_integrity",
] as const;

const CHECK_NAME_SET: ReadonlySet<string> = new Set(BUILT_IN_CHECK_NAMES);

// ---------------------------------------------------------------------------
// Types & ports
// ---------------------------------------------------------------------------

/**
 * Caller-injected digest port. May return the digest string directly or a
 * `Result<string, OntologyCodecError>`; both are validated (non-empty string,
 * bounded by MAX_DIGEST_LENGTH) before use.
 */
export type DigestFn = (
  canonicalInput: string,
) => string | Result<string, OntologyCodecError>;

export type CertificateElementKind = "entity" | "property" | "link" | "action";

export type CertificateElementRef =
  | { readonly kind: "entity"; readonly entity: string }
  | {
      readonly kind: "property";
      readonly entity: string;
      readonly property: string;
    }
  | { readonly kind: "link"; readonly link: string }
  | { readonly kind: "action"; readonly action: string };

export type CertificateCheckName =
  | "element_certified"
  | "schema_integrity"
  | "provenance_present";

export interface CertificateCheckRecord {
  readonly name: CertificateCheckName;
  readonly passed: boolean;
  readonly input_digest: string;
}

/** A re-checkable certification certificate (unsigned in this slice). */
export interface CertificationCertificate {
  readonly schema_version: "1.0";
  readonly ontology_digest: string;
  readonly element: CertificateElementRef;
  readonly element_digest: string;
  readonly checks: readonly CertificateCheckRecord[];
  readonly certificate_digest: string;
}

export type CertificateVerificationStatus = "valid" | "stale" | "invalid";

export interface CertificateVerificationCheckResult {
  readonly name: CertificateCheckName | string;
  readonly status: "passed" | "failed" | "stale" | "unknown_check";
  readonly expected_input_digest: string;
  readonly actual_input_digest: string | null;
}

export interface CertificateVerificationReport {
  readonly schema_version: "1.0";
  readonly status: CertificateVerificationStatus;
  readonly element: CertificateElementRef;
  readonly ontology_matches: boolean;
  readonly element_matches: boolean;
  readonly certificate_digest_matches: boolean;
  readonly checks: readonly CertificateVerificationCheckResult[];
}

export interface CertificateOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected digest port; REQUIRED for issue and verify. */
  readonly digest: DigestFn;
  /** Injected monotone clock for the certificate budget (optional). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Clock (mirrors LinkProposals buildClock / checkBudget)
// ---------------------------------------------------------------------------

interface CertClock {
  readonly now: () => number;
  readonly startMs: number;
}

function buildClock(nowFn: () => number): Result<CertClock> {
  let startMs: number;
  try {
    startMs = nowFn();
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "timeout",
        "the injected clock threw while reading the start time",
      ),
    );
  }
  if (!Number.isFinite(startMs)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "timeout",
        "the injected clock returned a non-finite start time",
      ),
    );
  }
  return ok({ now: nowFn, startMs });
}

function checkBudget(clock: CertClock): Result<null> {
  let elapsed: number;
  try {
    elapsed = clock.now() - clock.startMs;
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "timeout",
        "the injected clock threw while reading the time budget",
      ),
    );
  }
  if (!Number.isFinite(elapsed) || elapsed > MAX_CERTIFICATE_BUDGET_MS) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "timeout",
        `injected clock exceeded the certificate budget (${MAX_CERTIFICATE_BUDGET_MS} ms)`,
      ),
    );
  }
  return ok(null);
}

// ---------------------------------------------------------------------------
// Options & doc validation (every public entry point)
// ---------------------------------------------------------------------------

interface ValidatedOptions {
  readonly isProxy: IsProxyDetector;
  readonly digest: DigestFn | undefined;
  readonly clock: CertClock | undefined;
}

/**
 * Validate the injected `options` bag of a certificate entry point: the bag
 * must be a plain non-null object (never `undefined` — `isProxy` is REQUIRED),
 * its known fields are read through own descriptors only (accessors and
 * throwing reflection are refused), polluting keys are refused, `isProxy` must
 * be a function, and `digest` must be a function when the entry point needs
 * one. An optional `now` clock is wrapped and bounds-checked.
 */
function validateOptions(
  options: unknown,
  path: string,
  requireDigest: boolean,
): Result<ValidatedOptions> {
  // NOTE: `Array.isArray` can itself throw on a hostile input (a revoked
  // Proxy), so it runs inside try/catch and must never precede the error
  // return — the no-throw contract holds for every hostile input.
  if (
    options === null ||
    options === undefined ||
    typeof options !== "object"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object with a function isProxy detector, got ${
          options === null
            ? "null"
            : options === undefined
              ? "undefined"
              : typeof options
        }`,
      ),
    );
  }
  let optionsIsArray = false;
  try {
    optionsIsArray = Array.isArray(options);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} could not be inspected (array check threw on a hostile Proxy)`,
      ),
    );
  }
  if (optionsIsArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object with a function isProxy detector, got an array`,
      ),
    );
  }
  const bag = options as object;
  const polluting = refusePollutingOwnKeys(bag, path);
  if (!polluting.success) return polluting;
  let isProxy: unknown;
  let digest: unknown;
  let now: unknown;
  for (const key of ["isProxy", "digest", "now"] as const) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(bag, key);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading "${key}" at ${path}`,
        ),
      );
    }
    if (desc === undefined) continue;
    if ("get" in desc || "set" in desc) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `field "${key}" of ${path} is an accessor (getters are never invoked)`,
        ),
      );
    }
    if (key === "isProxy") isProxy = desc.value;
    else if (key === "digest") digest = desc.value;
    else now = desc.value;
  }
  if (typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector`,
      ),
    );
  }
  if (requireDigest && typeof digest !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.digest must be a function digest port`,
      ),
    );
  }
  if (now !== undefined && typeof now !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.now must be a function clock when provided`,
      ),
    );
  }
  let clock: CertClock | undefined;
  if (typeof now === "function") {
    const clockResult = buildClock(now as () => number);
    if (!clockResult.success) return clockResult;
    clock = clockResult.value;
  }
  return ok({
    isProxy: isProxy as IsProxyDetector,
    digest: typeof digest === "function" ? (digest as DigestFn) : undefined,
    clock,
  });
}

/**
 * Validate `doc` at the trust boundary: a Proxy gate BEFORE any reflection,
 * the module-private registry check (`isValidated` — the symbol brand alone
 * is forgeable), the wrapper's own data descriptors (an accessor `value` is
 * refused, so a getter is never invoked), and finally a pass through
 * `normalizeOntologyAst` to the canonical, byte-stable form.
 */
function validateDoc(
  doc: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<Validated<OntologyDocument>> {
  if (doc === null || typeof doc !== "object") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated ontology document at ${path}, got ${
          doc === null ? "null" : typeof doc
        }`,
      ),
    );
  }
  // The Proxy gate runs BEFORE any reflection — `Array.isArray` itself can
  // throw on a revoked Proxy, so the injected detector must get the first
  // chance to refuse the input, and the array check runs inside try/catch.
  const gate = proxyGate(doc, path, isProxy);
  if (gate) return err(gate);
  let docIsArray = false;
  try {
    docIsArray = Array.isArray(doc);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} could not be inspected (array check threw on a hostile Proxy)`,
      ),
    );
  }
  if (docIsArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated ontology document at ${path}, got an array`,
      ),
    );
  }
  if (!isValidated(doc)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} is not a validated ontology document (failed the registry check)`,
      ),
    );
  }
  let brandDesc: PropertyDescriptor | undefined;
  try {
    brandDesc = Object.getOwnPropertyDescriptor(doc, validatedBrand);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the validated brand at ${path}`,
      ),
    );
  }
  if (!brandDesc || "get" in brandDesc || "set" in brandDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} is missing the validated brand (or it is an accessor)`,
      ),
    );
  }
  if (brandDesc.value !== "OntologyAst") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} carries a forged validated brand`,
      ),
    );
  }
  let valueDesc: PropertyDescriptor | undefined;
  try {
    valueDesc = Object.getOwnPropertyDescriptor(doc, "value");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading the wrapper value at ${path}`,
      ),
    );
  }
  if (!valueDesc || "get" in valueDesc || "set" in valueDesc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.value is missing or an accessor (getters are never invoked)`,
      ),
    );
  }
  try {
    return ok(normalizeOntologyAst(doc as Validated<OntologyDocument>));
  } catch (cause) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `normalisation threw at ${path}: ${safeEcho(cause)}`,
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// Element reference validation
// ---------------------------------------------------------------------------

// Prototype-free map: a plain object literal would let an unrecognized kind
// such as "toString" or "constructor" resolve to an inherited function and
// slip past the `fields === undefined` guard.
const ELEMENT_KIND_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["entity", ["entity"]],
  ["property", ["entity", "property"]],
  ["link", ["link"]],
  ["action", ["action"]],
]);

/** Validate an untrusted element reference through own descriptors only. */
function validateElementRef(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<CertificateElementRef> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(raw, 4, path, isProxy);
  if (!plain.success) return plain;
  const expected = new Set<string>(["kind"]);
  let kindDesc: PropertyDescriptor | undefined;
  try {
    kindDesc = Object.getOwnPropertyDescriptor(raw, "kind");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        `${path}.kind`,
        `reflection threw while reading "kind" at ${path}`,
      ),
    );
  }
  if (!kindDesc || "get" in kindDesc || "set" in kindDesc) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.kind`,
        `element kind at ${path} is missing or an accessor`,
      ),
    );
  }
  const kind: unknown = kindDesc.value;
  const fields = ELEMENT_KIND_FIELDS.get(typeof kind === "string" ? kind : "");
  if (fields === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.kind`,
        `unknown element kind ${safeEcho(kind)} at ${path}`,
      ),
    );
  }
  for (const field of fields) expected.add(field);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  const expectedSorted = [...expected].sort(compareCodePoint);
  if (
    keys.length !== expectedSorted.length ||
    keys.some((key, i) => key !== expectedSorted[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `element at ${path} must carry exactly the keys ${expectedSorted.join(", ")}`,
      ),
    );
  }
  const out: Record<string, unknown> = { kind };
  for (const field of fields) {
    const valueDesc = Object.getOwnPropertyDescriptor(raw, field);
    if (!valueDesc || "get" in valueDesc || "set" in valueDesc) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${field}`,
          `element field "${field}" at ${path} is missing or an accessor`,
        ),
      );
    }
    const id = readIdentifier(valueDesc.value, `${path}.${field}`, isProxy);
    if (!id.success) return id;
    out[field] = id.value;
  }
  return ok(Object.freeze(out) as CertificateElementRef);
}

// ---------------------------------------------------------------------------
// Element resolution & canonical inputs
// ---------------------------------------------------------------------------

interface ResolvedElement {
  readonly found: boolean;
  readonly entity: OntologyEntity | undefined;
  readonly property: OntologyProperty | undefined;
  readonly propertyEntity: OntologyEntity | undefined;
  readonly link: OntologyLink | undefined;
  readonly action: OntologyKineticAction | undefined;
}

/** Find the target element inside the normalized document (no error if absent). */
function resolveElement(
  doc: Validated<OntologyDocument>,
  element: CertificateElementRef,
): ResolvedElement {
  const value = doc.value;
  switch (element.kind) {
    case "entity": {
      const entity = value.entities.find((e) => e.name === element.entity);
      return {
        found: entity !== undefined,
        entity,
        property: undefined,
        propertyEntity: undefined,
        link: undefined,
        action: undefined,
      };
    }
    case "property": {
      const propertyEntity = value.entities.find(
        (e) => e.name === element.entity,
      );
      const property = propertyEntity?.properties[element.property];
      return {
        found: propertyEntity !== undefined && property !== undefined,
        entity: undefined,
        property,
        propertyEntity,
        link: undefined,
        action: undefined,
      };
    }
    case "link": {
      const link = value.links.find((l) => l.name === element.link);
      return {
        found: link !== undefined,
        entity: undefined,
        property: undefined,
        propertyEntity: undefined,
        link,
        action: undefined,
      };
    }
    case "action": {
      const action = value.kinetic_actions.find(
        (a) => a.name === element.action,
      );
      return {
        found: action !== undefined,
        entity: undefined,
        property: undefined,
        propertyEntity: undefined,
        link: undefined,
        action,
      };
    }
  }
}

/** Canonical element input: exactly the contract-relevant fields per kind. */
function canonicalElementInput(
  element: CertificateElementRef,
  resolved: ResolvedElement,
): Record<string, unknown> {
  if (!resolved.found) {
    return { element, found: false };
  }
  switch (element.kind) {
    case "entity": {
      const entity = resolved.entity as OntologyEntity;
      const input: Record<string, unknown> = {
        name: entity.name,
        sensitivity_group: entity.sensitivity_group,
        identity_keys: entity.identity_keys,
        properties: entity.properties,
      };
      if (entity.bounded_context !== undefined) {
        input.bounded_context = entity.bounded_context;
      }
      if (entity.provenance !== undefined) {
        input.provenance = entity.provenance;
      }
      if (entity.structured_provenance !== undefined) {
        input.structured_provenance = entity.structured_provenance;
      }
      return input;
    }
    case "property": {
      const property = resolved.property as OntologyProperty;
      const input: Record<string, unknown> = {
        entity: (element as { entity: string }).entity,
        property: (element as { property: string }).property,
        type: property.type,
      };
      if (property.enum_values !== undefined) {
        input.enum_values = property.enum_values;
      }
      if (property.description !== undefined) {
        input.description = property.description;
      }
      return input;
    }
    case "link": {
      const link = resolved.link as OntologyLink;
      return {
        name: link.name,
        from: link.from,
        to: link.to,
        cardinality: link.cardinality,
        join: link.join,
      };
    }
    case "action": {
      const action = resolved.action as OntologyKineticAction;
      const input: Record<string, unknown> = {
        name: action.name,
        bounded_context: action.bounded_context,
        target: action.target,
        allowed_roles: action.allowed_roles,
        payload: action.payload,
        invariants: action.invariants,
      };
      if (action.requires_approval !== undefined) {
        input.requires_approval = action.requires_approval;
      }
      return input;
    }
  }
}

/** The provenance / reference slice that backs the `provenance_present` check. */
function provenanceInput(
  element: CertificateElementRef,
  resolved: ResolvedElement,
): Record<string, unknown> {
  if (!resolved.found) return { found: false };
  switch (element.kind) {
    case "entity": {
      const entity = resolved.entity as OntologyEntity;
      return {
        provenance: entity.provenance ?? [],
        structured_provenance: entity.structured_provenance ?? [],
      };
    }
    case "property": {
      const parent = resolved.propertyEntity as OntologyEntity;
      return {
        provenance: parent.provenance ?? [],
        structured_provenance: parent.structured_provenance ?? [],
      };
    }
    case "link": {
      const link = resolved.link as OntologyLink;
      return { from: link.from, to: link.to };
    }
    case "action": {
      const action = resolved.action as OntologyKineticAction;
      return { target: action.target, allowed_roles: action.allowed_roles };
    }
  }
}

// ---------------------------------------------------------------------------
// Built-in checks
// ---------------------------------------------------------------------------

interface BuiltInCheck {
  readonly name: CertificateCheckName;
  readonly passed: boolean;
  readonly input: Record<string, unknown>;
}

function computeBuiltInChecks(
  element: CertificateElementRef,
  resolved: ResolvedElement,
  doc: Validated<OntologyDocument>,
): readonly BuiltInCheck[] {
  const status: OntologyCertificationStatus = resolved.found
    ? effectiveCertificationStatus(elementCertificationStatus(resolved))
    : "draft";
  const certified = resolved.found && status === "certified";

  let provenancePassed = false;
  switch (element.kind) {
    case "entity":
      provenancePassed =
        (resolved.entity?.structured_provenance?.length ?? 0) > 0 ||
        (resolved.entity?.provenance?.length ?? 0) > 0;
      break;
    case "property":
      provenancePassed =
        (resolved.propertyEntity?.structured_provenance?.length ?? 0) > 0 ||
        (resolved.propertyEntity?.provenance?.length ?? 0) > 0;
      break;
    case "link": {
      const link = resolved.link;
      provenancePassed =
        link !== undefined &&
        entityExistsByName(doc, link.from) &&
        entityExistsByName(doc, link.to);
      break;
    }
    case "action": {
      const action = resolved.action;
      provenancePassed =
        action !== undefined &&
        entityExistsByName(doc, action.target) &&
        action.allowed_roles.length > 0;
      break;
    }
  }

  const checks: BuiltInCheck[] = [
    {
      name: "element_certified",
      passed: certified,
      input: { element, status },
    },
    {
      name: "provenance_present",
      passed: resolved.found && provenancePassed,
      input: provenanceInput(element, resolved),
    },
    {
      name: "schema_integrity",
      passed: resolved.found,
      input: canonicalElementInput(element, resolved),
    },
  ];
  return checks.sort((a, b) => compareCodePoint(a.name, b.name));
}

/** The certification status of the resolved element (draft when absent). */
function elementCertificationStatus(
  resolved: ResolvedElement,
): OntologyCertificationStatus | undefined {
  if (resolved.entity !== undefined) {
    return resolved.entity.certification_status;
  }
  if (resolved.property !== undefined) {
    return resolved.property.certification_status;
  }
  if (resolved.link !== undefined) {
    return resolved.link.certification_status;
  }
  if (resolved.action !== undefined) {
    return resolved.action.certification_status;
  }
  return undefined;
}

/** An entity with the given name exists in the document. */
function entityExistsByName(
  doc: Validated<OntologyDocument>,
  name: string,
): boolean {
  return doc.value.entities.some((entity) => entity.name === name);
}

// ---------------------------------------------------------------------------
// Digest port
// ---------------------------------------------------------------------------

/** Invoke the injected digest port safely and validate its output. */
function runDigest(
  digest: DigestFn,
  canonicalInput: string,
  path: string,
): Result<string> {
  let out: unknown;
  try {
    out = digest(canonicalInput);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "digest",
        `the injected digest port threw on the canonical input at ${path}`,
      ),
    );
  }
  if (out !== null && typeof out === "object") {
    // Inspect the Result-shaped return value with own data descriptors ONLY,
    // inside a try/catch: a throwing getter or a hostile proxy must never let
    // an exception escape runDigest (the no-throw contract of every exported
    // function).
    let success: unknown;
    let value: unknown;
    let error: unknown;
    let reflectionThrew = false;
    try {
      const successDesc = Object.getOwnPropertyDescriptor(out, "success");
      success =
        successDesc === undefined ||
        "get" in successDesc ||
        "set" in successDesc
          ? undefined
          : successDesc.value;
      const valueDesc = Object.getOwnPropertyDescriptor(out, "value");
      value =
        valueDesc === undefined || "get" in valueDesc || "set" in valueDesc
          ? undefined
          : valueDesc.value;
      const errorDesc = Object.getOwnPropertyDescriptor(out, "error");
      error =
        errorDesc === undefined || "get" in errorDesc || "set" in errorDesc
          ? undefined
          : errorDesc.value;
    } catch {
      reflectionThrew = true;
    }
    if (reflectionThrew) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "digest",
          `reflection threw while inspecting the digest port result at ${path}`,
        ),
      );
    }
    if (success === false) {
      let message = "unknown error";
      try {
        const m = (error as { message?: unknown } | undefined)?.message;
        if (typeof m === "string") message = m;
      } catch {
        // reading a hostile error message must not throw either
      }
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          "digest",
          `the injected digest port refused the canonical input at ${path}: ${safeEcho(message)}`,
        ),
      );
    }
    if (success === true) {
      out = value;
    }
  }
  if (typeof out !== "string" || out.length === 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "digest",
        `the injected digest port returned ${out === "" ? "an empty string" : typeof out} at ${path}`,
      ),
    );
  }
  if (out.length > MAX_DIGEST_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "digest",
        `digest at ${path} has ${out.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
      ),
    );
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Public: issueCertificate
// ---------------------------------------------------------------------------

/**
 * Issue a re-checkable certification certificate for a certified element.
 * Every built-in check must pass (the element must exist and be
 * `"certified"`); any failing check refuses issuance with
 * `MALFORMED_ONTOLOGY` — never a certificate for a failing check.
 */
export function issueCertificate(
  doc: Validated<OntologyDocument>,
  element: unknown,
  options: CertificateOptions,
): Result<CertificationCertificate> {
  const opts = validateOptions(options, "issueCertificate.options", true);
  if (!opts.success) return opts;
  const { isProxy, digest, clock } = opts.value;
  const docResult = validateDoc(doc, "doc", isProxy);
  if (!docResult.success) return docResult;
  const normalized = docResult.value;
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const elementResult = validateElementRef(element, "element", isProxy);
  if (!elementResult.success) return elementResult;
  const elementRef = elementResult.value;
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const resolved = resolveElement(normalized, elementRef);
  if (!resolved.found) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "element",
        `element ${safeEcho(JSON.stringify(elementRef))} does not exist in the document`,
      ),
    );
  }
  const checks = computeBuiltInChecks(elementRef, resolved, normalized);
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const records: CertificateCheckRecord[] = [];
  for (const check of checks) {
    const digestResult = runDigest(
      digest as DigestFn,
      serializeBriefJson(check.input),
      `${check.name}.input_digest`,
    );
    if (!digestResult.success) return digestResult;
    if (!check.passed) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `checks.${check.name}`,
          `built-in check "${check.name}" failed; refusing to issue a certificate`,
        ),
      );
    }
    records.push({
      name: check.name,
      passed: true,
      input_digest: digestResult.value,
    });
  }
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const ontologyDigest = runDigest(
    digest as DigestFn,
    serializeOntologyAst(normalized),
    "ontology_digest",
  );
  if (!ontologyDigest.success) return ontologyDigest;
  const elementDigest = runDigest(
    digest as DigestFn,
    serializeBriefJson(canonicalElementInput(elementRef, resolved)),
    "element_digest",
  );
  if (!elementDigest.success) return elementDigest;
  const body = {
    schema_version: "1.0" as const,
    ontology_digest: ontologyDigest.value,
    element: elementRef,
    element_digest: elementDigest.value,
    checks: records,
  };
  const certificateDigest = runDigest(
    digest as DigestFn,
    serializeBriefJson(body),
    "certificate_digest",
  );
  if (!certificateDigest.success) return certificateDigest;
  // Budget check AFTER the final digest: a slow digest port must not push the
  // operation over MAX_CERTIFICATE_BUDGET_MS and still return success.
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      ontology_digest: ontologyDigest.value,
      element: elementRef,
      element_digest: elementDigest.value,
      checks: Object.freeze(records.map((record) => Object.freeze(record))),
      certificate_digest: certificateDigest.value,
    }) as CertificationCertificate,
  );
}

// ---------------------------------------------------------------------------
// Public: verifyCertificate
// ---------------------------------------------------------------------------

interface DecodedCheckRecord {
  readonly name: string;
  readonly passed: boolean;
  readonly input_digest: string;
}

interface DecodedCertificate {
  readonly schema_version: string;
  readonly ontology_digest: string;
  readonly element: CertificateElementRef;
  readonly element_digest: string;
  readonly checks: readonly DecodedCheckRecord[];
  readonly certificate_digest: string;
}

/** Decode an untrusted certificate strictly via own descriptors only. */
function decodeCertificate(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<DecodedCertificate> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const expected = [
    "certificate_digest",
    "checks",
    "element",
    "element_digest",
    "ontology_digest",
    "schema_version",
  ].sort(compareCodePoint);
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== expected.length ||
    keys.some((key, i) => key !== expected[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `certificate at ${path} must carry exactly the keys ${expected.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    `${path}.schema_version`,
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    `${path}.schema_version`,
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.schema_version`,
        `unsupported certificate schema_version ${safeEcho(version.value)} at ${path}`,
      ),
    );
  }
  const digests: Record<string, string> = {};
  for (const field of [
    "ontology_digest",
    "element_digest",
    "certificate_digest",
  ] as const) {
    const rawDigest = readOwnDataProperty(
      raw,
      field,
      `${path}.${field}`,
      isProxy,
    );
    if (!rawDigest.success) return rawDigest;
    const str = readBoundedString(rawDigest.value, `${path}.${field}`, isProxy);
    if (!str.success) return str;
    if (str.value.length > MAX_DIGEST_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${path}.${field}`,
          `digest at ${path}.${field} has ${str.value.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
        ),
      );
    }
    digests[field] = str.value;
  }
  const elementRaw = readOwnDataProperty(
    raw,
    "element",
    `${path}.element`,
    isProxy,
  );
  if (!elementRaw.success) return elementRaw;
  const element = validateElementRef(
    elementRaw.value,
    `${path}.element`,
    isProxy,
  );
  if (!element.success) return element;
  const checksRaw = readOwnDataProperty(
    raw,
    "checks",
    `${path}.checks`,
    isProxy,
  );
  if (!checksRaw.success) return checksRaw;
  const checksArr = readDenseArray(
    checksRaw.value,
    MAX_CERTIFICATE_CHECKS,
    `${path}.checks`,
    isProxy,
  );
  if (!checksArr.success) {
    // Certificate-level contract: a sparse checks array is a MALFORMED record
    // at "certificate.checks" (readDenseArray refuses holes as HOSTILE_INPUT).
    if (checksArr.error.message.includes("sparse array hole")) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.checks`,
          `checks array at ${path}.checks is sparse (a hole was refused)`,
        ),
      );
    }
    return checksArr;
  }
  const records: DecodedCheckRecord[] = [];
  for (let i = 0; i < checksArr.value.length; i++) {
    const recordPath = `${path}.checks[${i}]`;
    const recordPlain = readPlainObject(
      checksArr.value[i],
      4,
      recordPath,
      isProxy,
    );
    if (!recordPlain.success) return recordPlain;
    const recordExpected = ["input_digest", "name", "passed"].sort(
      compareCodePoint,
    );
    const recordKeys = [...recordPlain.value.keys].sort(compareCodePoint);
    if (
      recordKeys.length !== recordExpected.length ||
      recordKeys.some((key, j) => key !== recordExpected[j])
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          recordPath,
          `check record at ${recordPath} must carry exactly the keys ${recordExpected.join(", ")}`,
        ),
      );
    }
    const nameRaw = readOwnDataProperty(
      checksArr.value[i],
      "name",
      `${recordPath}.name`,
      isProxy,
    );
    if (!nameRaw.success) return nameRaw;
    const name = readBoundedString(
      nameRaw.value,
      `${recordPath}.name`,
      isProxy,
    );
    if (!name.success) return name;
    const passedRaw = readOwnDataProperty(
      checksArr.value[i],
      "passed",
      `${recordPath}.passed`,
      isProxy,
    );
    if (!passedRaw.success) return passedRaw;
    if (typeof passedRaw.value !== "boolean") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${recordPath}.passed`,
          `check record "passed" at ${recordPath} must be a boolean, got ${typeof passedRaw.value}`,
        ),
      );
    }
    const digestRaw = readOwnDataProperty(
      checksArr.value[i],
      "input_digest",
      `${recordPath}.input_digest`,
      isProxy,
    );
    if (!digestRaw.success) return digestRaw;
    const recordDigest = readBoundedString(
      digestRaw.value,
      `${recordPath}.input_digest`,
      isProxy,
    );
    if (!recordDigest.success) return recordDigest;
    if (recordDigest.value.length > MAX_DIGEST_LENGTH) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${recordPath}.input_digest`,
          `digest at ${recordPath}.input_digest has ${recordDigest.value.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
        ),
      );
    }
    records.push({
      name: name.value,
      passed: passedRaw.value,
      input_digest: recordDigest.value,
    });
  }
  return ok({
    schema_version: version.value,
    ontology_digest: digests.ontology_digest,
    element: element.value,
    element_digest: digests.element_digest,
    checks: records,
    certificate_digest: digests.certificate_digest,
  });
}

/**
 * Offline verifier. Recomputes the certificate digest over the certificate's
 * own body, re-runs every named check against the document, and requires
 * EXACTLY ONE record for each built-in check — missing, duplicate, or
 * unexpected records are rejected as `invalid`. `valid` means only that the
 * certificate is structurally valid and internally consistent under the
 * caller-supplied digest; it is NOT an authenticity or trust decision. A
 * recomputed ontology digest that differs from the certificate's makes the
 * result `stale`, never `valid`, even when the element itself is unchanged.
 */
export function verifyCertificate(
  doc: Validated<OntologyDocument>,
  certificate: unknown,
  options: CertificateOptions,
): Result<CertificateVerificationReport> {
  const opts = validateOptions(options, "verifyCertificate.options", true);
  if (!opts.success) return opts;
  const { isProxy, digest, clock } = opts.value;
  const docResult = validateDoc(doc, "doc", isProxy);
  if (!docResult.success) return docResult;
  const normalized = docResult.value;
  const decoded = decodeCertificate(certificate, "certificate", isProxy);
  if (!decoded.success) return decoded;
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const resolved = resolveElement(normalized, decoded.value.element);
  const builtIn = computeBuiltInChecks(
    decoded.value.element,
    resolved,
    normalized,
  );
  const builtInByName = new Map<string, BuiltInCheck>();
  for (const check of builtIn) builtInByName.set(check.name, check);
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  // Recompute the input digest of every built-in check with the caller's port.
  const recomputedDigests = new Map<string, string>();
  for (const check of builtIn) {
    const digestResult = runDigest(
      digest as DigestFn,
      serializeBriefJson(check.input),
      `${check.name}.input_digest`,
    );
    if (!digestResult.success) return digestResult;
    recomputedDigests.set(check.name, digestResult.value);
  }
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const recomputedElementDigest = runDigest(
    digest as DigestFn,
    serializeBriefJson(canonicalElementInput(decoded.value.element, resolved)),
    "element_digest",
  );
  if (!recomputedElementDigest.success) return recomputedElementDigest;
  const recomputedOntologyDigest = runDigest(
    digest as DigestFn,
    serializeOntologyAst(normalized),
    "ontology_digest",
  );
  if (!recomputedOntologyDigest.success) return recomputedOntologyDigest;
  const recomputedCertificateDigest = runDigest(
    digest as DigestFn,
    serializeBriefJson({
      schema_version: decoded.value.schema_version,
      ontology_digest: decoded.value.ontology_digest,
      element: decoded.value.element,
      element_digest: decoded.value.element_digest,
      checks: decoded.value.checks,
    }),
    "certificate_digest",
  );
  if (!recomputedCertificateDigest.success) return recomputedCertificateDigest;
  // Budget check AFTER the final digest: a slow digest port must not push the
  // operation over MAX_CERTIFICATE_BUDGET_MS and still return success.
  if (clock !== undefined) {
    const budget = checkBudget(clock);
    if (!budget.success) return budget;
  }
  const certificateDigestMatches =
    recomputedCertificateDigest.value === decoded.value.certificate_digest;

  // Exactly one record per built-in check; missing / duplicate / unexpected
  // records are rejected as `invalid` (never treated as passing).
  const seenNames = new Map<string, number>();
  for (const record of decoded.value.checks) {
    seenNames.set(record.name, (seenNames.get(record.name) ?? 0) + 1);
  }
  const checkResults: CertificateVerificationCheckResult[] = [];
  for (const record of decoded.value.checks) {
    const occurrences = seenNames.get(record.name) ?? 0;
    if (!CHECK_NAME_SET.has(record.name)) {
      checkResults.push(
        Object.freeze({
          name: record.name,
          status: "unknown_check",
          expected_input_digest: "",
          actual_input_digest: record.input_digest,
        }),
      );
      continue;
    }
    if (occurrences > 1) {
      checkResults.push(
        Object.freeze({
          name: record.name,
          status: "failed",
          expected_input_digest: recomputedDigests.get(record.name) ?? "",
          actual_input_digest: record.input_digest,
        }),
      );
      continue;
    }
    const recomputed = builtInByName.get(record.name);
    const recomputedDigest = recomputedDigests.get(record.name) ?? "";
    // A recorded failure is authoritative: a built-in check recorded with
    // `passed !== true` makes the certificate invalid even when the recomputed
    // check would pass now (the failing state must never be silently re-run to
    // a pass). Recomputation alone never upgrades a recorded failure.
    if (record.passed !== true || !recomputed?.passed) {
      checkResults.push(
        Object.freeze({
          name: record.name,
          status: "failed",
          expected_input_digest: recomputedDigest,
          actual_input_digest: record.input_digest,
        }),
      );
      continue;
    }
    if (record.input_digest !== recomputedDigest) {
      checkResults.push(
        Object.freeze({
          name: record.name,
          status: "stale",
          expected_input_digest: recomputedDigest,
          actual_input_digest: record.input_digest,
        }),
      );
      continue;
    }
    checkResults.push(
      Object.freeze({
        name: record.name,
        status: "passed",
        expected_input_digest: recomputedDigest,
        actual_input_digest: record.input_digest,
      }),
    );
  }
  for (const builtInName of BUILT_IN_CHECK_NAMES) {
    if ((seenNames.get(builtInName) ?? 0) === 0) {
      checkResults.push(
        Object.freeze({
          name: builtInName,
          status: "failed",
          expected_input_digest: recomputedDigests.get(builtInName) ?? "",
          actual_input_digest: null,
        }),
      );
    }
  }

  const elementMatches =
    recomputedElementDigest.value === decoded.value.element_digest;
  const ontologyMatches =
    recomputedOntologyDigest.value === decoded.value.ontology_digest;
  const completeCheckSet =
    decoded.value.checks.length === BUILT_IN_CHECK_NAMES.length &&
    [...BUILT_IN_CHECK_NAMES].every((name) => seenNames.get(name) === 1);
  const anyFailedOrUnknown = checkResults.some(
    (result) => result.status === "failed" || result.status === "unknown_check",
  );
  const anyStale = checkResults.some((result) => result.status === "stale");
  let status: CertificateVerificationStatus;
  if (!certificateDigestMatches || !completeCheckSet || anyFailedOrUnknown) {
    status = "invalid";
  } else if (anyStale || !elementMatches || !ontologyMatches) {
    status = "stale";
  } else {
    status = "valid";
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      status,
      element: decoded.value.element,
      ontology_matches: ontologyMatches,
      element_matches: elementMatches,
      certificate_digest_matches: certificateDigestMatches,
      checks: Object.freeze(checkResults),
    }) as CertificateVerificationReport,
  );
}

// ---------------------------------------------------------------------------
// Public: serializeCertificate / serializeCertificateVerification
// ---------------------------------------------------------------------------

const CERTIFICATE_REPORT_FIELDS = [
  "certificate_digest_matches",
  "checks",
  "element",
  "element_matches",
  "ontology_matches",
  "schema_version",
  "status",
].sort(compareCodePoint);

const REPORT_CHECK_FIELDS = [
  "actual_input_digest",
  "expected_input_digest",
  "name",
  "status",
].sort(compareCodePoint);

/** Strictly decode a verification report via own descriptors only. */
function decodeReport(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<Record<string, unknown>> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 16, path, isProxy);
  if (!plain.success) return plain;
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== CERTIFICATE_REPORT_FIELDS.length ||
    keys.some((key, i) => key !== CERTIFICATE_REPORT_FIELDS[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `report at ${path} must carry exactly the keys ${CERTIFICATE_REPORT_FIELDS.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    `${path}.schema_version`,
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    `${path}.schema_version`,
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.schema_version`,
        `unsupported report schema_version ${safeEcho(version.value)} at ${path}`,
      ),
    );
  }
  const statusRaw = readOwnDataProperty(
    raw,
    "status",
    `${path}.status`,
    isProxy,
  );
  if (!statusRaw.success) return statusRaw;
  const status = readBoundedString(statusRaw.value, `${path}.status`, isProxy);
  if (!status.success) return status;
  if (
    status.value !== "valid" &&
    status.value !== "stale" &&
    status.value !== "invalid"
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.status`,
        `unknown verification status ${safeEcho(status.value)} at ${path}`,
      ),
    );
  }
  const booleans: Record<string, boolean> = {};
  for (const field of [
    "ontology_matches",
    "element_matches",
    "certificate_digest_matches",
  ] as const) {
    const boolRaw = readOwnDataProperty(
      raw,
      field,
      `${path}.${field}`,
      isProxy,
    );
    if (!boolRaw.success) return boolRaw;
    if (typeof boolRaw.value !== "boolean") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${field}`,
          `report field "${field}" at ${path} must be a boolean, got ${typeof boolRaw.value}`,
        ),
      );
    }
    booleans[field] = boolRaw.value;
  }
  const elementRaw = readOwnDataProperty(
    raw,
    "element",
    `${path}.element`,
    isProxy,
  );
  if (!elementRaw.success) return elementRaw;
  const element = validateElementRef(
    elementRaw.value,
    `${path}.element`,
    isProxy,
  );
  if (!element.success) return element;
  const checksRaw = readOwnDataProperty(
    raw,
    "checks",
    `${path}.checks`,
    isProxy,
  );
  if (!checksRaw.success) return checksRaw;
  const checksArr = readDenseArray(
    checksRaw.value,
    MAX_CERTIFICATE_CHECKS,
    `${path}.checks`,
    isProxy,
  );
  if (!checksArr.success) return checksArr;
  const decodedChecks: Record<string, unknown>[] = [];
  for (let i = 0; i < checksArr.value.length; i++) {
    const recordPath = `${path}.checks[${i}]`;
    const recordPlain = readPlainObject(
      checksArr.value[i],
      4,
      recordPath,
      isProxy,
    );
    if (!recordPlain.success) return recordPlain;
    const recordKeys = [...recordPlain.value.keys].sort(compareCodePoint);
    if (
      recordKeys.length !== REPORT_CHECK_FIELDS.length ||
      recordKeys.some((key, j) => key !== REPORT_CHECK_FIELDS[j])
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          recordPath,
          `check result at ${recordPath} must carry exactly the keys ${REPORT_CHECK_FIELDS.join(", ")}`,
        ),
      );
    }
    const nameRaw = readOwnDataProperty(
      checksArr.value[i],
      "name",
      `${recordPath}.name`,
      isProxy,
    );
    if (!nameRaw.success) return nameRaw;
    const name = readBoundedString(
      nameRaw.value,
      `${recordPath}.name`,
      isProxy,
    );
    if (!name.success) return name;
    const statusRaw2 = readOwnDataProperty(
      checksArr.value[i],
      "status",
      `${recordPath}.status`,
      isProxy,
    );
    if (!statusRaw2.success) return statusRaw2;
    const checkStatus = readBoundedString(
      statusRaw2.value,
      `${recordPath}.status`,
      isProxy,
    );
    if (!checkStatus.success) return checkStatus;
    if (
      checkStatus.value !== "passed" &&
      checkStatus.value !== "failed" &&
      checkStatus.value !== "stale" &&
      checkStatus.value !== "unknown_check"
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${recordPath}.status`,
          `unknown check status ${safeEcho(checkStatus.value)} at ${recordPath}`,
        ),
      );
    }
    const expectedRaw = readOwnDataProperty(
      checksArr.value[i],
      "expected_input_digest",
      `${recordPath}.expected_input_digest`,
      isProxy,
    );
    if (!expectedRaw.success) return expectedRaw;
    const expected = readBoundedString(
      expectedRaw.value,
      `${recordPath}.expected_input_digest`,
      isProxy,
    );
    if (!expected.success) return expected;
    const actualRaw = readOwnDataProperty(
      checksArr.value[i],
      "actual_input_digest",
      `${recordPath}.actual_input_digest`,
      isProxy,
    );
    if (!actualRaw.success) return actualRaw;
    let actual: string | null;
    if (actualRaw.value === null) {
      actual = null;
    } else {
      const actualStr = readBoundedString(
        actualRaw.value,
        `${recordPath}.actual_input_digest`,
        isProxy,
      );
      if (!actualStr.success) return actualStr;
      actual = actualStr.value;
    }
    decodedChecks.push({
      name: name.value,
      status: checkStatus.value,
      expected_input_digest: expected.value,
      actual_input_digest: actual,
    });
  }
  return ok({
    schema_version: version.value,
    status: status.value,
    element: element.value,
    ontology_matches: booleans.ontology_matches,
    element_matches: booleans.element_matches,
    certificate_digest_matches: booleans.certificate_digest_matches,
    checks: decodedChecks,
  });
}

/** Serialise a validated certificate deterministically (trailing newline). */
export function serializeCertificate(
  certificate: unknown,
  options: Pick<CertificateOptions, "isProxy">,
): Result<string> {
  const opts = validateOptions(options, "serializeCertificate.options", false);
  if (!opts.success) return opts;
  const decoded = decodeCertificate(
    certificate,
    "certificate",
    opts.value.isProxy,
  );
  if (!decoded.success) return decoded;
  return ok(
    `${serializeBriefJson({
      schema_version: decoded.value.schema_version,
      ontology_digest: decoded.value.ontology_digest,
      element: decoded.value.element,
      element_digest: decoded.value.element_digest,
      checks: decoded.value.checks,
      certificate_digest: decoded.value.certificate_digest,
    })}\n`,
  );
}

/** Serialise a validated verification report deterministically. */
export function serializeCertificateVerification(
  report: unknown,
  options: Pick<CertificateOptions, "isProxy">,
): Result<string> {
  const opts = validateOptions(
    options,
    "serializeCertificateVerification.options",
    false,
  );
  if (!opts.success) return opts;
  const decoded = decodeReport(report, "report", opts.value.isProxy);
  if (!decoded.success) return decoded;
  return ok(`${serializeBriefJson(decoded.value)}\n`);
}
