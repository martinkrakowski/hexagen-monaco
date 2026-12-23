// packages/ontology/src/core/OntologyDeploy.ts
//
// HXO34: deterministic `plan` / `apply` and journaled rollback for ontology
// deploys. `planOntologyDeploy` composes the schema migration (HXO9
// `diffOntologyMigrations`) and the RLS policy and MCP tool diff (HXO17
// `planOntologyChange`) into ONE deterministic `OntologyDeployPlan` artefact
// whose `plan_digest` and `deployment_id` are derived from canonical plan
// content via an injected `DigestFn` — never from a clock or random source.
// `applyOntologyDeploy` executes the plan steps in order through an injected
// `DeployStepExecutorPort` while journalling `started` / `completed` /
// `failed` entries through an injected `DeployJournalPort`; re-invoking with
// the same `deployment_id` and `plan_digest` resumes from the first
// incomplete step. `rollbackOntologyDeploy` replays the reverse payloads of
// every completed step in reverse order.
//
// Zero `node:*`, filesystem, database, or network imports: this module is
// pure domain logic. No exported function throws — every refusal is a
// `Result<T, OntologyCodecError>`.

import {
  err,
  isValidated,
  ok,
  OntologyCodecError,
  validatedBrand,
  type IsProxyDetector,
  type OntologyDocument,
  type OntologyLink,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_SERIALIZE_DEPTH,
  normalizeOntologyAst,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  refusePollutingOwnKeys,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";
import {
  MAX_DIGEST_LENGTH,
  type DigestFn,
} from "./CertificationCertificate.js";
import { diffOntologyMigrations } from "./OntologyMigration.js";
import { planOntologyChange } from "./OntologyChangePlan.js";
import {
  compilePostgresRlsPolicies,
  POLICY_TENANT_SUFFIX,
} from "./PostgresRlsPolicies.js";
import { rowSecurityStatements } from "./LinkTables.js";
import {
  compileMcpReadTools,
  type McpReadToolDescriptor,
} from "./McpReadToolTarget.js";
import {
  compileMcpKineticTools,
  type McpKineticToolDescriptor,
} from "./McpKineticToolTarget.js";

// ---------------------------------------------------------------------------
// Constants & bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of steps a deploy plan may carry. */
export const MAX_DEPLOY_STEPS = 128;

/**
 * Hard cap on the number of journal entries a journal may carry. It must
 * support a COMPLETE apply-and-rollback lifecycle with one retry per step on
 * each side: a forward apply appends `started` + `completed` per step (2 x
 * MAX_DEPLOY_STEPS entries), a retried step adds `started` + `failed` (2 more
 * per step), and a rollback needs the same again.
 * The core enforces this bound BEFORE every append, so a journal can never
 * grow past the bound and become unreadable for the next invocation.
 */
export const MAX_JOURNAL_ENTRIES = MAX_DEPLOY_STEPS * 8;

/** Wall-clock budget for a deploy operation (plan, apply, or rollback). */
export const MAX_DEPLOY_BUDGET_MS = 2_000;

/** Longest serialised step payload accepted (characters). */
export const MAX_STEP_CONTENT_BYTES = 65_536;

/**
 * Aggregate JSON node budget shared across the decoding of ONE step (its
 * forward AND reverse payloads). Every array element, object field value, and
 * scalar counts as one node; the budget is enforced BEFORE descending into a
 * container, so a hostile plan cannot force unbounded recursion allocations
 * ahead of the serialised-size check.
 */
export const MAX_STEP_DECODE_NODES = 16_384;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** The three composed artefact families a deploy step may carry. */
export type OntologyDeployStepKind = "migration" | "mcp_tool" | "rls_policy";

/**
 * One deploy step: a deterministic id, its artefact family, and the forward
 * and reverse payloads the executor interprets. Payloads are plain,
 * JSON-serialisable data (strings, booleans, numbers, arrays, objects) —
 * never functions, accessors, or class instances.
 */
export interface OntologyDeployStep {
  readonly step_id: string;
  readonly kind: OntologyDeployStepKind;
  readonly forward: Readonly<Record<string, unknown>>;
  readonly reverse: Readonly<Record<string, unknown>>;
}

/**
 * The deterministic deploy plan. `plan_digest` covers the canonical
 * serialisation of the plan body WITHOUT `plan_digest` and `deployment_id`;
 * `deployment_id` is derived deterministically from `plan_digest` — both via
 * the injected `DigestFn`, never from a clock or random source.
 */
export interface OntologyDeployPlan {
  readonly schema_version: "1.0";
  readonly status: "unchanged" | "changed";
  readonly steps: readonly OntologyDeployStep[];
  readonly plan_digest: string;
  readonly deployment_id: string;
}

/** Journal status of one deploy step. */
export type DeployJournalStatus = "started" | "completed" | "failed";

/** Journal phase: forward apply progress or reverse rollback progress. */
export type DeployJournalPhase = "forward" | "reverse";

/**
 * One journal entry: which plan, which step, what happened. `phase` is
 * `"forward"` for apply entries and `"reverse"` for rollback entries; it is
 * optional on READ (absent means `"forward"`, for journals recorded before
 * the phase field existed) but always written by the core.
 */
export interface DeployJournalEntry {
  readonly deployment_id: string;
  readonly plan_digest: string;
  readonly step_index: number;
  readonly step_id: string;
  readonly status: DeployJournalStatus;
  readonly phase?: DeployJournalPhase;
}

/**
 * Caller-supplied journal port. `read` returns the observed entries (in
 * append order) either directly or as a `Result`; `append` records one
 * entry. The core never touches the filesystem or a database itself.
 */
export interface DeployJournalPort {
  readonly read: () =>
    | readonly DeployJournalEntry[]
    | Result<readonly DeployJournalEntry[], OntologyCodecError>;
  readonly append: (
    entry: DeployJournalEntry,
  ) => void | Result<null, OntologyCodecError>;
}

/**
 * Caller-supplied step executor port: executes one step's payload in the
 * given direction. The core never applies SQL, RLS, or tool changes itself.
 */
export interface DeployStepExecutorPort {
  /**
   * Contract: `execute` MUST be idempotent per (step_id, direction). A step
   * whose outcome was never recorded (the journal keeps only `started`) is
   * executed again on resume and, in the reverse direction, on rollback, so
   * an executor must treat an already-applied forward step (or an
   * already-reversed one) as success.
   */
  readonly execute: (
    step: OntologyDeployStep,
    direction: "forward" | "reverse",
  ) => void | Result<null, OntologyCodecError>;
}

export interface OntologyDeployPlanOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected digest port; REQUIRED (deterministic plan identity). */
  readonly digest: DigestFn;
  /** Injected monotone clock for the operation budget (optional). */
  readonly now?: () => number;
}

export interface OntologyDeployApplyOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected digest port (plan-integrity verification); REQUIRED. */
  readonly digest: DigestFn;
  /** Injected journal port; REQUIRED. */
  readonly journal: DeployJournalPort;
  /** Injected step executor port; REQUIRED. */
  readonly executor: DeployStepExecutorPort;
  /** Injected monotone clock for the operation budget (optional). */
  readonly now?: () => number;
}

export interface OntologyDeployRollbackOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected digest port (plan-integrity verification); REQUIRED. */
  readonly digest: DigestFn;
  /** Injected journal port; REQUIRED. */
  readonly journal: DeployJournalPort;
  /** Injected step executor port; REQUIRED. */
  readonly executor: DeployStepExecutorPort;
  /** Injected monotone clock for the operation budget (optional). */
  readonly now?: () => number;
}

/** The apply report. Never partial success: any failure is an `err`. */
export interface OntologyDeployApplyReport {
  readonly schema_version: "1.0";
  readonly deployment_id: string;
  readonly plan_digest: string;
  readonly status: "applied" | "resumed";
  /** Step index execution began at (0 on a fresh apply). */
  readonly resumed_from: number;
  /** Step ids completed during THIS call, in execution order. */
  readonly completed: readonly string[];
}

/** The rollback report. */
export interface OntologyDeployRollbackReport {
  readonly schema_version: "1.0";
  readonly deployment_id: string;
  readonly plan_digest: string;
  readonly status: "rolled_back";
  /** Step ids rolled back, in execution (reverse) order. */
  readonly rolled_back: readonly string[];
}

export interface SerializeOntologyDeployPlanOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
}

// ---------------------------------------------------------------------------
// Options validation (mirrors HandoverPack.validateHandoverOptions)
// ---------------------------------------------------------------------------

interface ValidatedDeployOptions {
  readonly isProxy: IsProxyDetector;
  readonly digest: DigestFn | undefined;
  readonly journal: DeployJournalPort | undefined;
  readonly executor: DeployStepExecutorPort | undefined;
  readonly clock: DecodeClock | undefined;
}

function readFunctionField(
  bag: object,
  key: string,
  path: string,
): Result<unknown> {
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
}

/**
 * Validate one injected port OBJECT (`journal` / `executor`): a plain
 * non-null object whose member functions are read through own descriptors
 * only (accessors and throwing reflection are refused), with polluting keys
 * refused and the object gated by the injected `isProxy` detector.
 */
function validatePortObject(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  requiredMembers: readonly string[],
): Result<Record<string, unknown>> {
  if (raw === null || raw === undefined || typeof raw !== "object") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain port object, got ${
          raw === null ? "null" : raw === undefined ? "undefined" : typeof raw
        }`,
      ),
    );
  }
  let rawIsArray = false;
  try {
    rawIsArray = Array.isArray(raw);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} could not be inspected (array check threw on a hostile Proxy)`,
      ),
    );
  }
  if (rawIsArray) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain port object, got an array`,
      ),
    );
  }
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const members: Record<string, unknown> = {};
  for (const member of requiredMembers) {
    const value = readFunctionField(raw, member, `${path}.${member}`);
    if (!value.success) return value;
    if (value.value === undefined || typeof value.value !== "function") {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path}.${member} must be a function`,
        ),
      );
    }
    members[member] = value.value;
  }
  return ok(members);
}

/**
 * Validate the injected `options` bag of a deploy entry point: the bag must
 * be a plain non-null object, its known fields are read through own
 * descriptors only (accessors and throwing reflection are refused),
 * polluting keys are refused, and the injected ports must be present and
 * well-formed when required. The `isProxy` detector is read FIRST and gates
 * the bag itself so a transparent Proxy masquerading as options can never
 * pass.
 */
function validateDeployOptions(
  options: unknown,
  path: string,
  requireDigest: boolean,
  requireJournal: boolean,
  requireExecutor: boolean,
): Result<ValidatedDeployOptions> {
  if (
    options === null ||
    options === undefined ||
    typeof options !== "object"
  ) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path} must be a plain object with function ports, got ${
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
        `${path} must be a plain object with function ports, got an array`,
      ),
    );
  }
  const bag = options as object;
  // Proxy gate FIRST: read the `isProxy` detector through its own descriptor,
  // gate the bag with it, and only then inspect polluting keys or other
  // fields — a hostile Proxy must never reach a descriptor probe first.
  const isProxyRaw = readFunctionField(bag, "isProxy", path);
  if (!isProxyRaw.success) return isProxyRaw;
  if (typeof isProxyRaw.value !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.isProxy must be a function Proxy detector`,
      ),
    );
  }
  const isProxy = isProxyRaw.value as IsProxyDetector;
  const optionsGate = proxyGate(bag, path, isProxy);
  if (optionsGate) return err(optionsGate);
  const polluting = refusePollutingOwnKeys(bag, path, isProxy);
  if (!polluting.success) return polluting;
  const digestRaw = readFunctionField(bag, "digest", path);
  if (!digestRaw.success) return digestRaw;
  const journalRaw = readFunctionField(bag, "journal", path);
  if (!journalRaw.success) return journalRaw;
  const executorRaw = readFunctionField(bag, "executor", path);
  if (!executorRaw.success) return executorRaw;
  const nowRaw = readFunctionField(bag, "now", path);
  if (!nowRaw.success) return nowRaw;
  if (requireDigest && typeof digestRaw.value !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.digest must be a function digest port`,
      ),
    );
  }
  if (digestRaw.value !== undefined && typeof digestRaw.value !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.digest must be a function digest port when provided`,
      ),
    );
  }
  let journal: DeployJournalPort | undefined;
  if (journalRaw.value !== undefined || requireJournal) {
    const members = validatePortObject(
      journalRaw.value,
      `${path}.journal`,
      isProxy,
      ["read", "append"],
    );
    if (!members.success) return members;
    journal = {
      read: members.value.read as DeployJournalPort["read"],
      append: members.value.append as DeployJournalPort["append"],
    };
  }
  let executor: DeployStepExecutorPort | undefined;
  if (executorRaw.value !== undefined || requireExecutor) {
    const members = validatePortObject(
      executorRaw.value,
      `${path}.executor`,
      isProxy,
      ["execute"],
    );
    if (!members.success) return members;
    executor = {
      execute: members.value.execute as DeployStepExecutorPort["execute"],
    };
  }
  if (nowRaw.value !== undefined && typeof nowRaw.value !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `${path}.now must be a function clock when provided`,
      ),
    );
  }
  let clock: DecodeClock | undefined;
  if (typeof nowRaw.value === "function") {
    const clockResult = buildClock(nowRaw.value as () => number);
    if (!clockResult.success) return clockResult;
    clock = clockResult.value;
  }
  return ok({
    isProxy,
    digest:
      typeof digestRaw.value === "function"
        ? (digestRaw.value as DigestFn)
        : undefined,
    journal,
    executor,
    clock,
  });
}

// ---------------------------------------------------------------------------
// Digest port (mirrors HandoverPack.runDigest)
// ---------------------------------------------------------------------------

/** Invoke the injected digest port safely and validate its output. */
function runDigest(
  digest: DigestFn,
  canonicalInput: string,
  path: string,
  isProxy: IsProxyDetector,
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
    const gate = proxyGate(out, "digest", isProxy);
    if (gate) return err(gate);
    let success: unknown;
    let value: unknown;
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
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "digest",
          `the injected digest port refused the canonical input at ${path}`,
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
        "HOSTILE_INPUT",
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
// Document validation (mirrors HandoverPack.validateDoc)
// ---------------------------------------------------------------------------

function validateDeployDoc(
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
// Journal entry shape
// ---------------------------------------------------------------------------

const JOURNAL_ENTRY_FIELDS = [
  "deployment_id",
  "plan_digest",
  "status",
  "step_id",
  "step_index",
].sort(compareCodePoint);

/** With the phase field present, exactly these six keys are accepted. */
const JOURNAL_ENTRY_FIELDS_WITH_PHASE = [...JOURNAL_ENTRY_FIELDS, "phase"].sort(
  compareCodePoint,
);

const JOURNAL_PHASES: ReadonlySet<string> = new Set(["forward", "reverse"]);

const JOURNAL_STATUSES: ReadonlySet<string> = new Set([
  "started",
  "completed",
  "failed",
]);

/** Read a bounded, non-empty digest string (<= MAX_DIGEST_LENGTH). */
function readBoundedDigest(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<string> {
  const str = readBoundedString(raw, path, isProxy);
  if (!str.success) return str;
  if (str.value.length > MAX_DIGEST_LENGTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `digest at ${path} has ${str.value.length} characters, exceeding MAX_DIGEST_LENGTH (${MAX_DIGEST_LENGTH})`,
      ),
    );
  }
  return str;
}

/**
 * Decode one untrusted journal entry through own descriptors only: exactly
 * the five canonical keys, a bounded digest pair, a non-negative safe
 * integer `step_index` below MAX_DEPLOY_STEPS, and a known status.
 */
function decodeJournalEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<DeployJournalEntry> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const keys = [...plain.value.keys].sort(compareCodePoint);
  const hasPhase = keys.includes("phase");
  const expectedFields = hasPhase
    ? JOURNAL_ENTRY_FIELDS_WITH_PHASE
    : JOURNAL_ENTRY_FIELDS;
  if (
    keys.length !== expectedFields.length ||
    keys.some((key, i) => key !== expectedFields[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `journal entry at ${path} must carry exactly the keys ${expectedFields.join(", ")}`,
      ),
    );
  }
  const deploymentRaw = readOwnDataProperty(
    raw,
    "deployment_id",
    `${path}.deployment_id`,
    isProxy,
  );
  if (!deploymentRaw.success) return deploymentRaw;
  const deploymentId = readBoundedDigest(
    deploymentRaw.value,
    `${path}.deployment_id`,
    isProxy,
  );
  if (!deploymentId.success) return deploymentId;
  const digestRaw = readOwnDataProperty(
    raw,
    "plan_digest",
    `${path}.plan_digest`,
    isProxy,
  );
  if (!digestRaw.success) return digestRaw;
  const planDigest = readBoundedDigest(
    digestRaw.value,
    `${path}.plan_digest`,
    isProxy,
  );
  if (!planDigest.success) return planDigest;
  const indexRaw = readOwnDataProperty(
    raw,
    "step_index",
    `${path}.step_index`,
    isProxy,
  );
  if (!indexRaw.success) return indexRaw;
  const stepIndex = indexRaw.value;
  if (
    typeof stepIndex !== "number" ||
    !Number.isSafeInteger(stepIndex) ||
    stepIndex < 0
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.step_index`,
        `journal entry at ${path} carries a non-integer or negative step_index`,
      ),
    );
  }
  if (stepIndex >= MAX_DEPLOY_STEPS) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        `${path}.step_index`,
        `journal entry at ${path} carries step_index ${stepIndex}, exceeding MAX_DEPLOY_STEPS (${MAX_DEPLOY_STEPS})`,
      ),
    );
  }
  const stepIdRaw = readOwnDataProperty(
    raw,
    "step_id",
    `${path}.step_id`,
    isProxy,
  );
  if (!stepIdRaw.success) return stepIdRaw;
  const stepId = readBoundedString(stepIdRaw.value, `${path}.step_id`, isProxy);
  if (!stepId.success) return stepId;
  const statusRaw = readOwnDataProperty(
    raw,
    "status",
    `${path}.status`,
    isProxy,
  );
  if (!statusRaw.success) return statusRaw;
  const status = readBoundedString(statusRaw.value, `${path}.status`, isProxy);
  if (!status.success) return status;
  if (!JOURNAL_STATUSES.has(status.value)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.status`,
        `journal entry at ${path} carries an unknown status ${safeEcho(status.value)}`,
      ),
    );
  }
  let phase: DeployJournalPhase = "forward";
  if (hasPhase) {
    const phaseRaw = readOwnDataProperty(
      raw,
      "phase",
      `${path}.phase`,
      isProxy,
    );
    if (!phaseRaw.success) return phaseRaw;
    const phaseValue = readBoundedString(
      phaseRaw.value,
      `${path}.phase`,
      isProxy,
    );
    if (!phaseValue.success) return phaseValue;
    if (!JOURNAL_PHASES.has(phaseValue.value)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.phase`,
          `journal entry at ${path} carries an unknown phase ${safeEcho(phaseValue.value)}`,
        ),
      );
    }
    phase = phaseValue.value as DeployJournalPhase;
  }
  const decoded: DeployJournalEntry = {
    deployment_id: deploymentId.value,
    plan_digest: planDigest.value,
    step_index: stepIndex,
    step_id: stepId.value,
    status: status.value as DeployJournalStatus,
    phase,
  };
  return ok(decoded);
}

/**
 * Refuse a SPARSE journal array with MALFORMED_ONTOLOGY before
 * `readDenseArray` (whose hole refusal is HOSTILE_INPUT) sees it: the brief
 * requires the malformed-journal code for sparse journals. The journal
 * LENGTH bound (MAX_JOURNAL_ENTRIES) is enforced BEFORE the descriptor scan,
 * so an oversized declared length can never force an unbounded walk.
 */
function refuseSparseJournal(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  maxEntries: number,
): Result<null> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  let isArray = false;
  let len = 0;
  try {
    isArray = Array.isArray(raw);
    if (isArray) {
      const lenDesc = Object.getOwnPropertyDescriptor(raw, "length");
      len = typeof lenDesc?.value === "number" ? lenDesc.value : -1;
    }
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while inspecting the journal at ${path}`,
      ),
    );
  }
  if (!isArray) return ok(null);
  // Length bound BEFORE the walk: a declared length beyond MAX_JOURNAL_ENTRIES
  // is refused outright (the sparse-hole scan below is then bounded by a
  // length the journal could never legally carry).
  if (len > maxEntries) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `journal at ${path} declares ${len} entries, exceeding MAX_JOURNAL_ENTRIES (${maxEntries})`,
      ),
    );
  }
  for (let i = 0; i < len; i++) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(raw, String(i));
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while reading journal index ${i} at ${path}`,
        ),
      );
    }
    if (!desc) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          path,
          `refuses malformed or sparse journal entries (sparse hole at index ${i} of ${path})`,
        ),
      );
    }
  }
  return ok(null);
}

// ---------------------------------------------------------------------------
// Journal analysis
// ---------------------------------------------------------------------------

interface JournalAnalysis {
  /** Latest FORWARD-phase status per step index (absent = never journaled). */
  readonly forwardLatest: Map<number, DeployJournalStatus>;
  /** Latest REVERSE-phase status per step index (absent = never rolled back). */
  readonly reverseLatest: Map<number, DeployJournalStatus>;
}

/**
 * Validate an ordered journal entry list against the plan: every entry must
 * carry the plan's `deployment_id` and `plan_digest`, reference a step index
 * within the plan, and follow the per-phase sequencing rules. FORWARD
 * entries come first, in non-decreasing step-index order starting at 0, with
 * a per-step `started` -> terminal sequence. REVERSE (rollback) entries come
 * after, and MUST start at the HIGHEST completed, not-yet-rolled-back step,
 * proceeding contiguously downward with no skipped indexes: after a
 * `completed` reverse step the next entry must target exactly one index
 * lower; after a `failed` reverse step the next entry must retry the SAME
 * index; while a `started` reverse step is open every following entry must
 * be its terminal status. Each rollback rolls back a step whose FORWARD
 * status is `completed`, with the same per-step `started` -> terminal
 * sequence. A forward entry after any reverse entry is refused.
 */
function analyzeJournal(
  entries: readonly DeployJournalEntry[],
  plan: OntologyDeployPlan,
): Result<JournalAnalysis> {
  const forwardLatest = new Map<number, DeployJournalStatus>();
  const reverseLatest = new Map<number, DeployJournalStatus>();
  let previousForwardIndex = -1;
  let previousReverseIndex = -1;
  let previousReverseStatus: DeployJournalStatus | undefined;
  let sawReverse = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const path = `journal[${i}]`;
    const phase = entry.phase ?? "forward";
    if (i === 0 && phase !== "forward") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.phase`,
          `refuses out-of-sequence journal entries (first entry is a ${phase} entry, expected a forward entry at step index 0)`,
        ),
      );
    }
    if (entry.deployment_id !== plan.deployment_id) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.deployment_id`,
          "refuses resume and rollback when plan_digest differs from journal (deployment_id mismatch)",
        ),
      );
    }
    if (entry.plan_digest !== plan.plan_digest) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.plan_digest`,
          "refuses resume and rollback when plan_digest differs from journal",
        ),
      );
    }
    if (entry.step_index >= plan.steps.length) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.step_index`,
          `journal entry at ${path} references step index ${entry.step_index} outside the plan (${plan.steps.length} steps)`,
        ),
      );
    }
    if (entry.step_id !== plan.steps[entry.step_index].step_id) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.step_id`,
          `journal entry at ${path} references step_id ${safeEcho(entry.step_id)} that does not match the plan step`,
        ),
      );
    }
    if (phase === "forward") {
      if (sawReverse) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.phase`,
            `refuses out-of-sequence journal entries (forward entry after rollback entries at ${path})`,
          ),
        );
      }
      if (previousForwardIndex < 0 && entry.step_index !== 0 && i === 0) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.step_index`,
            `refuses out-of-sequence journal entries (first entry references step index ${entry.step_index}, expected 0)`,
          ),
        );
      }
      if (entry.step_index < previousForwardIndex) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.step_index`,
            `refuses out-of-sequence journal entries (step index ${entry.step_index} after ${previousForwardIndex})`,
          ),
        );
      }
      if (entry.step_index > previousForwardIndex) {
        // Contiguous forward progression: a step's entries may only arrive
        // at the NEXT index after the previous step COMPLETED. Skipped or
        // prematurely advanced indexes are refused BEFORE execution — a
        // journal that skipped an index would leave firstIncompleteStep
        // pointing at the gap, letting apply append step 1 after step 2 and
        // leave a journal the next invocation rejects as out of order.
        if (entry.step_index !== previousForwardIndex + 1) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.step_index`,
              `refuses out-of-sequence journal entries (step index ${entry.step_index} skips index ${previousForwardIndex + 1}; forward progression must be contiguous)`,
            ),
          );
        }
        if (
          previousForwardIndex >= 0 &&
          forwardLatest.get(previousForwardIndex) !== "completed"
        ) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.step_index`,
              `refuses out-of-sequence journal entries (step index ${entry.step_index} advances past step ${previousForwardIndex}, whose latest status is ${forwardLatest.get(previousForwardIndex)}; a step must be completed before the next starts)`,
            ),
          );
        }
      }
      const prior = forwardLatest.get(entry.step_index);
      if (entry.status === "started") {
        // A new `started` is legal only for an UNRECORDED step or one whose
        // latest status is `failed` (a retry). A start after `completed`
        // would re-execute an already completed (non-idempotent) action.
        if (prior === "started" || prior === "completed") {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.status`,
              prior === "started"
                ? `refuses duplicate journal entries (repeated started for step index ${entry.step_index})`
                : `refuses duplicate journal entries (started for already completed step index ${entry.step_index})`,
            ),
          );
        }
      } else {
        // completed / failed must follow an open started.
        if (prior !== "started") {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.status`,
              `refuses out-of-order journal entries (${entry.status} without started for step index ${entry.step_index})`,
            ),
          );
        }
      }
      previousForwardIndex = entry.step_index;
      forwardLatest.set(entry.step_index, entry.status);
    } else {
      sawReverse = true;
      // Rollback sequencing: the rollback must start at the HIGHEST completed
      // (not-yet-rolled-back) step and proceed contiguously downward. A
      // lower index may only follow COMPLETION of the prior reverse step
      // (then exactly one lower); a FAILED reverse step is retried at the
      // same index; while a reverse `started` is open only its terminal
      // status may follow. Skipped indexes are refused BEFORE execution —
      // otherwise rollback would append higher indexes after a low one and
      // leave a journal a later invocation rejects as out of order.
      if (previousReverseStatus === undefined) {
        let highestCompleted = -1;
        for (let i = 0; i < plan.steps.length; i++) {
          const latest = forwardLatest.get(i);
          // A forward step left at `started` has an unknown outcome and is
          // rolled back too (its reverse execution is idempotent).
          if (latest === "completed" || latest === "started") {
            highestCompleted = i;
          }
        }
        if (highestCompleted < 0) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.step_index`,
              `refuses out-of-sequence journal entries (rollback entry at ${path} but no completed forward step exists to roll back)`,
            ),
          );
        }
        if (entry.step_index !== highestCompleted) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.step_index`,
              `refuses out-of-sequence journal entries (rollback must start at the highest completed step ${highestCompleted}, not ${entry.step_index})`,
            ),
          );
        }
      } else if (previousReverseStatus === "completed") {
        if (entry.step_index !== previousReverseIndex - 1) {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.step_index`,
              `refuses out-of-sequence journal entries (rollback must proceed contiguously downward: step index ${entry.step_index} follows completed step ${previousReverseIndex}, expected ${previousReverseIndex - 1})`,
            ),
          );
        }
      } else if (entry.step_index !== previousReverseIndex) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.step_index`,
            `refuses out-of-sequence journal entries (step ${previousReverseIndex} was ${previousReverseStatus === "started" ? "started without a terminal status" : "failed"}, so the next rollback entry must target the same step, not ${entry.step_index})`,
          ),
        );
      }
      // A step may only be rolled back after its forward execution completed.
      const forwardOfStep = forwardLatest.get(entry.step_index);
      if (forwardOfStep !== "completed" && forwardOfStep !== "started") {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            `${path}.step_index`,
            `refuses out-of-order journal entries (rollback entry for step index ${entry.step_index} without a completed forward entry)`,
          ),
        );
      }
      const prior = reverseLatest.get(entry.step_index);
      if (entry.status === "started") {
        if (prior === "started") {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.status`,
              `refuses duplicate journal entries (repeated started for rollback step index ${entry.step_index})`,
            ),
          );
        }
        if (prior === "completed") {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.status`,
              `refuses duplicate journal entries (rollback started for already rolled back step index ${entry.step_index})`,
            ),
          );
        }
      } else {
        // completed / failed must follow an open rollback started.
        if (prior !== "started") {
          return err(
            new OntologyCodecError(
              "MALFORMED_ONTOLOGY",
              `${path}.status`,
              `refuses out-of-order journal entries (rollback ${entry.status} without started for step index ${entry.step_index})`,
            ),
          );
        }
      }
      previousReverseIndex = entry.step_index;
      previousReverseStatus = entry.status;
      reverseLatest.set(entry.step_index, entry.status);
    }
  }
  return ok({ forwardLatest, reverseLatest });
}

/** First step index whose latest FORWARD journal status is not `completed`. */
function firstIncompleteStep(analysis: JournalAnalysis, total: number): number {
  for (let i = 0; i < total; i++) {
    if (analysis.forwardLatest.get(i) !== "completed") return i;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Port invocation (mirrors HandoverPack.runRestoreCheck)
// ---------------------------------------------------------------------------

/**
 * Invoke an injected port function safely, unwrap a Result-shaped return
 * value through own descriptors, and refuse thrown/refused/Proxy-shaped
 * outcomes. Used for `journal.read`, `journal.append`, and `executor.execute`.
 */
function runPort(
  port: () => unknown,
  portName: string,
  path: string,
  isProxy: IsProxyDetector,
): Result<unknown> {
  let out: unknown;
  try {
    out = port();
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `the injected ${portName} port threw`,
      ),
    );
  }
  if (out !== null && typeof out === "object") {
    const gate = proxyGate(out, path, isProxy);
    if (gate) return err(gate);
    let success: unknown;
    let value: unknown;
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
    } catch {
      reflectionThrew = true;
    }
    if (reflectionThrew) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `reflection threw while inspecting the ${portName} port result`,
        ),
      );
    }
    if (success === false) {
      // Fixed refusal wording: the port-provided message is NEVER echoed —
      // `safeEcho` strips controls and truncates but does not redact content,
      // so a port message carrying a sample or sensitive value could leak it.
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `the injected ${portName} port refused the operation`,
        ),
      );
    }
    if (success === true) {
      out = value;
    }
  }
  return ok(out);
}

/**
 * Append one journal entry safely, unwrapping the port's Result shape, and
 * ENFORCE the journal bound BEFORE appending: a journal that grew past
 * MAX_JOURNAL_ENTRIES could never be read again (readDenseArray refuses it),
 * so the capacity check happens here — before every append — and refuses
 * with BOUNDS_EXCEEDED instead of letting the journal become unreadable.
 */
function appendJournalEntry(
  journal: DeployJournalPort,
  entry: DeployJournalEntry,
  isProxy: IsProxyDetector,
  recordedCount: number,
): Result<null> {
  if (recordedCount >= MAX_JOURNAL_ENTRIES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "journal.append",
        `journal already carries ${recordedCount} entries; appending would exceed MAX_JOURNAL_ENTRIES (${MAX_JOURNAL_ENTRIES}) and make the journal unreadable`,
      ),
    );
  }
  const appended = runPort(
    () => journal.append(entry),
    "journal append",
    "journal.append",
    isProxy,
  );
  if (!appended.success) return appended;
  return ok(null);
}

// ---------------------------------------------------------------------------
// Plan decoding (descriptor-only, with digest verification)
// ---------------------------------------------------------------------------

const PLAN_FIELDS = [
  "deployment_id",
  "plan_digest",
  "schema_version",
  "status",
  "steps",
].sort(compareCodePoint);

const STEP_FIELDS = ["forward", "kind", "reverse", "step_id"].sort(
  compareCodePoint,
);

const STEP_KINDS: ReadonlySet<string> = new Set([
  "migration",
  "mcp_tool",
  "rls_policy",
]);

/**
 * Shared decode budget for ONE step: aggregate node count across the step's
 * forward AND reverse payloads, and a per-payload byte budget (reset at each
 * payload boundary) that is enforced DURING decoding — before descending into
 * a container or copying another string — so a hostile plan can never force
 * large allocations ahead of the serialised-size check.
 */
interface JsonDecodeBudget {
  nodes: number;
  bytes: number;
}

/** Payload fields that carry generated SQL. */
const SQL_FIELDS: ReadonlySet<string> = new Set(["target_sql", "prior_sql"]);

/** Deep-copy one untrusted JSON payload value through own descriptors only. */
function decodeJsonData(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
  depth: number,
  budget: JsonDecodeBudget,
): Result<unknown> {
  if (depth > MAX_SERIALIZE_DEPTH) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `payload at ${path} exceeds MAX_SERIALIZE_DEPTH (${MAX_SERIALIZE_DEPTH})`,
      ),
    );
  }
  // Aggregate node budget: enforced BEFORE descending or allocating.
  budget.nodes += 1;
  if (budget.nodes > MAX_STEP_DECODE_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `payload decoding at ${path} exceeds the aggregate node budget (${MAX_STEP_DECODE_NODES} nodes per step)`,
      ),
    );
  }
  if (raw === null) {
    budget.bytes += 4;
    return ok(null);
  }
  const type = typeof raw;
  if (type === "string") {
    const str = readBoundedString(raw, path, isProxy);
    if (!str.success) return str;
    budget.bytes += str.value.length + 2;
    if (budget.bytes > MAX_STEP_CONTENT_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `payload decoding at ${path} exceeds the aggregate byte budget (MAX_STEP_CONTENT_BYTES, ${MAX_STEP_CONTENT_BYTES}) during decode`,
        ),
      );
    }
    return ok(str.value);
  }
  if (type === "boolean") {
    budget.bytes += 5;
    return ok(raw);
  }
  if (type === "number") {
    if (!Number.isFinite(raw as number)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          path,
          `payload at ${path} carries a non-finite number`,
        ),
      );
    }
    budget.bytes += String(raw).length;
    if (budget.bytes > MAX_STEP_CONTENT_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `payload decoding at ${path} exceeds the aggregate byte budget (MAX_STEP_CONTENT_BYTES, ${MAX_STEP_CONTENT_BYTES}) during decode`,
        ),
      );
    }
    return ok(raw);
  }
  if (type === "object") {
    let isArray = false;
    try {
      isArray = Array.isArray(raw);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `${path} could not be inspected (array check threw on a hostile Proxy)`,
        ),
      );
    }
    if (isArray) {
      const arr = readDenseArray(raw, 256, path, isProxy);
      if (!arr.success) return arr;
      // The container itself must fit the aggregate byte budget BEFORE its
      // elements are decoded and copied.
      budget.bytes += 2;
      if (budget.bytes > MAX_STEP_CONTENT_BYTES) {
        return err(
          new OntologyCodecError(
            "BOUNDS_EXCEEDED",
            path,
            `payload decoding at ${path} exceeds the aggregate byte budget (MAX_STEP_CONTENT_BYTES, ${MAX_STEP_CONTENT_BYTES}) during decode`,
          ),
        );
      }
      const out: unknown[] = [];
      for (let i = 0; i < arr.value.length; i++) {
        const item = decodeJsonData(
          arr.value[i],
          `${path}[${i}]`,
          isProxy,
          depth + 1,
          budget,
        );
        if (!item.success) return item;
        out.push(item.value);
      }
      return ok(out);
    }
    const plain = readPlainObject(raw, 32, path, isProxy);
    if (!plain.success) return plain;
    budget.bytes += 2;
    if (budget.bytes > MAX_STEP_CONTENT_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `payload decoding at ${path} exceeds the aggregate byte budget (MAX_STEP_CONTENT_BYTES, ${MAX_STEP_CONTENT_BYTES}) during decode`,
        ),
      );
    }
    const out: Record<string, unknown> = {};
    for (const key of plain.value.keys) {
      // Generated SQL is longer than an ontology string; the aggregate byte
      // budget of the payload bounds it instead.
      const sql = plain.value.record[key];
      if (depth === 0 && SQL_FIELDS.has(key) && typeof sql === "string") {
        budget.nodes += 1;
        budget.bytes += sql.length + 2;
        if (budget.bytes > MAX_STEP_CONTENT_BYTES) {
          return err(
            new OntologyCodecError(
              "BOUNDS_EXCEEDED",
              `${path}.${key}`,
              `payload decoding at ${path}.${key} exceeds the aggregate byte budget (MAX_STEP_CONTENT_BYTES, ${MAX_STEP_CONTENT_BYTES}) during decode`,
            ),
          );
        }
        out[key] = sql;
        continue;
      }
      const value = decodeJsonData(
        plain.value.record[key],
        `${path}.${safeEcho(key)}`,
        isProxy,
        depth + 1,
        budget,
      );
      if (!value.success) return value;
      out[key] = value.value;
    }
    return ok(out);
  }
  return err(
    new OntologyCodecError(
      "MALFORMED_ONTOLOGY",
      path,
      `payload at ${path} carries a non-JSON ${type} value`,
    ),
  );
}

function decodeStep(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<OntologyDeployStep> {
  const gate = proxyGate(raw, path, isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, path);
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== STEP_FIELDS.length ||
    keys.some((key, i) => key !== STEP_FIELDS[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `deploy step at ${path} must carry exactly the keys ${STEP_FIELDS.join(", ")}`,
      ),
    );
  }
  const stepIdRaw = readOwnDataProperty(
    raw,
    "step_id",
    `${path}.step_id`,
    isProxy,
  );
  if (!stepIdRaw.success) return stepIdRaw;
  const stepId = readBoundedString(stepIdRaw.value, `${path}.step_id`, isProxy);
  if (!stepId.success) return stepId;
  const kindRaw = readOwnDataProperty(raw, "kind", `${path}.kind`, isProxy);
  if (!kindRaw.success) return kindRaw;
  const kind = readBoundedString(kindRaw.value, `${path}.kind`, isProxy);
  if (!kind.success) return kind;
  if (!STEP_KINDS.has(kind.value)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${path}.kind`,
        `deploy step at ${path} carries an unknown kind ${safeEcho(kind.value)}`,
      ),
    );
  }
  const decodedPayloads: Record<"forward" | "reverse", unknown> = {
    forward: undefined,
    reverse: undefined,
  };
  // One SHARED budget for the whole step: the node count spans both payloads
  // (a hostile plan cannot split an oversized structure across the forward
  // and reverse boundary), while the byte budget restarts per payload so each
  // is held to the same MAX_STEP_CONTENT_BYTES limit it is finally checked
  // against — but DURING decode, before the allocations it bounds.
  const budget: JsonDecodeBudget = { nodes: 0, bytes: 0 };
  for (const field of ["forward", "reverse"] as const) {
    budget.bytes = 0;
    const payloadRaw = readOwnDataProperty(
      raw,
      field,
      `${path}.${field}`,
      isProxy,
    );
    if (!payloadRaw.success) return payloadRaw;
    const payload = decodeJsonData(
      payloadRaw.value,
      `${path}.${field}`,
      isProxy,
      0,
      budget,
    );
    if (!payload.success) return payload;
    if (payload.value === null || typeof payload.value !== "object") {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `${path}.${field}`,
          `payload at ${path}.${field} must be a plain object`,
        ),
      );
    }
    const serialised = serializeBriefJson(payload.value);
    if (serialised.length > MAX_STEP_CONTENT_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `${path}.${field}`,
          `payload at ${path}.${field} serialises to ${serialised.length} characters, exceeding MAX_STEP_CONTENT_BYTES (${MAX_STEP_CONTENT_BYTES})`,
        ),
      );
    }
    decodedPayloads[field] = payload.value;
  }
  return ok({
    step_id: stepId.value,
    kind: kind.value as OntologyDeployStepKind,
    forward: decodedPayloads.forward as Readonly<Record<string, unknown>>,
    reverse: decodedPayloads.reverse as Readonly<Record<string, unknown>>,
  });
}

/**
 * Strictly decode an untrusted `OntologyDeployPlan` via own descriptors
 * only, then verify `plan_digest` and `deployment_id` against the canonical
 * plan body recomputed from the decoded content.
 */
function decodePlan(
  raw: unknown,
  isProxy: IsProxyDetector,
  digestFn: DigestFn,
  verifyIntegrity: boolean,
): Result<OntologyDeployPlan> {
  const gate = proxyGate(raw, "plan", isProxy);
  if (gate) return err(gate);
  const polluting = refusePollutingOwnKeys(raw, "plan");
  if (!polluting.success) return polluting;
  const plain = readPlainObject(raw, 8, "plan", isProxy);
  if (!plain.success) return plain;
  const keys = [...plain.value.keys].sort(compareCodePoint);
  if (
    keys.length !== PLAN_FIELDS.length ||
    keys.some((key, i) => key !== PLAN_FIELDS[i])
  ) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "plan",
        `plan must carry exactly the keys ${PLAN_FIELDS.join(", ")}`,
      ),
    );
  }
  const versionRaw = readOwnDataProperty(
    raw,
    "schema_version",
    "plan.schema_version",
    isProxy,
  );
  if (!versionRaw.success) return versionRaw;
  const version = readBoundedString(
    versionRaw.value,
    "plan.schema_version",
    isProxy,
  );
  if (!version.success) return version;
  if (version.value !== "1.0") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "plan.schema_version",
        `unsupported plan schema_version ${safeEcho(version.value)}`,
      ),
    );
  }
  const statusRaw = readOwnDataProperty(raw, "status", "plan.status", isProxy);
  if (!statusRaw.success) return statusRaw;
  const status = readBoundedString(statusRaw.value, "plan.status", isProxy);
  if (!status.success) return status;
  if (status.value !== "unchanged" && status.value !== "changed") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "plan.status",
        `unknown plan status ${safeEcho(status.value)}`,
      ),
    );
  }
  const stepsRaw = readOwnDataProperty(raw, "steps", "plan.steps", isProxy);
  if (!stepsRaw.success) return stepsRaw;
  const stepsArr = readDenseArray(
    stepsRaw.value,
    MAX_DEPLOY_STEPS,
    "plan.steps",
    isProxy,
  );
  if (!stepsArr.success) return stepsArr;
  const steps: OntologyDeployStep[] = [];
  const seenStepIds = new Set<string>();
  for (let i = 0; i < stepsArr.value.length; i++) {
    const step = decodeStep(stepsArr.value[i], `plan.steps[${i}]`, isProxy);
    if (!step.success) return step;
    if (seenStepIds.has(step.value.step_id)) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `plan.steps[${i}].step_id`,
          `duplicate step_id at plan.steps[${i}].step_id`,
        ),
      );
    }
    seenStepIds.add(step.value.step_id);
    if (
      i > 0 &&
      compareCodePoint(steps[i - 1].step_id, step.value.step_id) > 0
    ) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `plan.steps[${i}].step_id`,
          "plan steps must be code-point sorted by step_id",
        ),
      );
    }
    steps.push(step.value);
  }
  const digestRaw = readOwnDataProperty(
    raw,
    "plan_digest",
    "plan.plan_digest",
    isProxy,
  );
  if (!digestRaw.success) return digestRaw;
  const planDigest = readBoundedDigest(
    digestRaw.value,
    "plan.plan_digest",
    isProxy,
  );
  if (!planDigest.success) return planDigest;
  const deploymentRaw = readOwnDataProperty(
    raw,
    "deployment_id",
    "plan.deployment_id",
    isProxy,
  );
  if (!deploymentRaw.success) return deploymentRaw;
  const deploymentId = readBoundedDigest(
    deploymentRaw.value,
    "plan.deployment_id",
    isProxy,
  );
  if (!deploymentId.success) return deploymentId;
  const body = {
    schema_version: "1.0" as const,
    status: status.value as "unchanged" | "changed",
    steps,
  };
  if (!verifyIntegrity) {
    return ok({
      schema_version: "1.0",
      status: body.status,
      steps: Object.freeze(steps.map((step) => Object.freeze(step))),
      plan_digest: planDigest.value,
      deployment_id: deploymentId.value,
    });
  }
  const recomputedDigest = runDigest(
    digestFn,
    serializeBriefJson(body),
    "plan.plan_digest",
    isProxy,
  );
  if (!recomputedDigest.success) return recomputedDigest;
  if (recomputedDigest.value !== planDigest.value) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "plan.plan_digest",
        "refuses resume and rollback when plan_digest differs from journal (plan body does not match plan_digest)",
      ),
    );
  }
  const recomputedDeployment = runDigest(
    digestFn,
    serializeBriefJson({ plan_digest: planDigest.value }),
    "plan.deployment_id",
    isProxy,
  );
  if (!recomputedDeployment.success) return recomputedDeployment;
  if (recomputedDeployment.value !== deploymentId.value) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "plan.deployment_id",
        "plan.deployment_id does not match the derived deployment identity",
      ),
    );
  }
  return ok({
    schema_version: "1.0",
    status: body.status,
    steps: Object.freeze(steps.map((step) => Object.freeze(step))),
    plan_digest: planDigest.value,
    deployment_id: deploymentId.value,
  });
}

// ---------------------------------------------------------------------------
// Public: planOntologyDeploy
// ---------------------------------------------------------------------------

/**
 * Compute the destructive allowances implied by removals between the two
 * documents (mirrors OntologyChangePlan.destructiveAllowances).
 */
function deriveDestructiveAllowances(
  beforeDoc: OntologyDocument,
  afterDoc: OntologyDocument,
): { entity?: string; field?: string; link?: string }[] {
  const allowances: { entity?: string; field?: string; link?: string }[] = [];
  const afterEntityMap = new Map(afterDoc.entities.map((e) => [e.name, e]));
  for (const entity of beforeDoc.entities) {
    const afterEntity = afterEntityMap.get(entity.name);
    if (afterEntity === undefined) {
      allowances.push({ entity: entity.name });
      continue;
    }
    for (const field of Object.keys(entity.properties)) {
      if (!Object.hasOwn(afterEntity.properties, field)) {
        allowances.push({ entity: entity.name, field });
      }
    }
  }
  const afterLinks = new Set(afterDoc.links.map((l: OntologyLink) => l.name));
  for (const link of beforeDoc.links) {
    if (!afterLinks.has(link.name)) {
      allowances.push({ link: link.name });
    }
  }
  return allowances;
}

/** Local snake_case (mirrors OntologyMigration.snakeCase / table identifiers). */
function deploySnakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * Dependency phase of a step, prefixed to its `step_id` so the plan's
 * code-point sort IS the dependency order: removals run top-down (MCP tools,
 * RLS policies, then links, fields, entities) and additions bottom-up
 * (entities, fields, enum values, links, then RLS policies and MCP tools).
 * Rollback walks the plan in reverse, so it recreates a table before the
 * policies that reference it.
 *
 * A table's two policies take separate phases so the restrictive tenant
 * policy is never absent while the permissive read policy is in force: on
 * add or modify the tenant policy is planned first (p50, then the read policy
 * p51); on removal the read policy goes first (p20, then the tenant policy
 * p21). Plain policy-name order would put the read policy first in both
 * directions. Rollback walks the plan in reverse and keeps the same guarantee.
 */
function deployPhase(
  kind: OntologyDeployStepKind,
  change: string,
  policyName?: string,
): string {
  const phase = (n: number): string => `p${String(n).padStart(2, "0")}`;
  if (kind === "mcp_tool") return phase(change === "removed" ? 10 : 60);
  if (kind === "rls_policy") {
    const tenant = policyName?.endsWith(POLICY_TENANT_SUFFIX) === true;
    if (change === "removed") return phase(tenant ? 21 : 20);
    return phase(tenant ? 50 : 51);
  }
  switch (change) {
    case "drop_link":
      return phase(30);
    case "drop_field":
      return phase(31);
    case "drop_entity":
      return phase(32);
    case "add_entity":
      return phase(40);
    case "add_field":
      return phase(41);
    case "add_enum_value":
      return phase(42);
    case "add_link":
      return phase(43);
    default:
      return phase(45);
  }
}

/** The inverse migration kind and its destructiveness, per forward kind. */
const INVERSE_MIGRATION_KIND: Record<
  string,
  { kind: string; destructive: boolean }
> = {
  add_entity: { kind: "drop_entity", destructive: true },
  drop_entity: { kind: "add_entity", destructive: false },
  add_field: { kind: "drop_field", destructive: true },
  drop_field: { kind: "add_field", destructive: false },
  add_link: { kind: "drop_link", destructive: true },
  drop_link: { kind: "add_link", destructive: false },
  add_enum_value: { kind: "restore_enum_values", destructive: true },
};

/**
 * Build the FORWARD payload for one schema-migration change: the kind and
 * identity keys PLUS the NORMALISED TARGET definitions the executor needs to
 * actually perform the change (the target entity / property / link
 * definition, or the target enum values, taken from the AFTER document).
 * Without them the executor receives only the step and direction and could
 * not perform an `add_entity` / `add_field` / `add_link` / `add_enum_value`.
 */
function migrationForwardPayload(
  change: {
    kind: string;
    entity: string;
    tableId: string;
    field?: string;
    destructive: boolean;
  },
  afterDoc: OntologyDocument,
): Record<string, unknown> {
  const forward: Record<string, unknown> = {
    change_kind: change.kind,
    destructive: change.destructive,
    entity: change.entity,
    table_id: change.tableId,
  };
  if (change.field !== undefined) {
    forward.field = change.field;
  }
  const afterEntity = afterDoc.entities.find((e) => e.name === change.entity);
  if (change.kind === "add_entity" && afterEntity !== undefined) {
    forward.target_entity = structuredClone(afterEntity);
  }
  if (
    (change.kind === "add_field" || change.kind === "add_enum_value") &&
    change.field !== undefined
  ) {
    const targetField = afterEntity?.properties[change.field];
    if (targetField !== undefined) {
      if (change.kind === "add_field") {
        forward.target_field = structuredClone(targetField);
      } else {
        forward.target_enum_values = structuredClone(
          targetField.enum_values as unknown,
        );
      }
    }
  }
  if (change.kind === "add_link") {
    const target = afterDoc.links.find(
      (l: OntologyLink) => l.name === change.entity,
    );
    if (target !== undefined) forward.target_link = structuredClone(target);
  }
  return forward;
}

/**
 * Build the REVERSE payload for one schema-migration change: a kind-specific
 * inverse carrying the PRIOR values needed to restore removed or modified
 * state (a dropped field's prior definition, a dropped entity's prior
 * definition, a dropped link's prior definition, a widened enum's prior
 * values). Never a copy of the forward payload.
 */
function migrationReversePayload(
  change: {
    kind: string;
    entity: string;
    tableId: string;
    field?: string;
    destructive: boolean;
  },
  beforeDoc: OntologyDocument,
): Record<string, unknown> {
  const inverse = INVERSE_MIGRATION_KIND[change.kind] ?? {
    kind: change.kind,
    destructive: change.destructive,
  };
  const reverse: Record<string, unknown> = {
    change_kind: inverse.kind,
    destructive: inverse.destructive,
    entity: change.entity,
    table_id: change.tableId,
  };
  if (change.field !== undefined) {
    reverse.field = change.field;
  }
  if (change.kind === "drop_entity") {
    const prior = beforeDoc.entities.find((e) => e.name === change.entity);
    if (prior !== undefined) reverse.prior_entity = structuredClone(prior);
  }
  if (
    (change.kind === "drop_field" || change.kind === "add_enum_value") &&
    change.field !== undefined
  ) {
    const prior = beforeDoc.entities.find((e) => e.name === change.entity);
    const priorField = prior?.properties[change.field];
    if (priorField !== undefined) {
      if (change.kind === "drop_field") {
        reverse.prior_field = structuredClone(priorField);
      } else {
        reverse.prior_enum_values = structuredClone(
          priorField.enum_values as unknown,
        );
      }
    }
  }
  if (change.kind === "drop_link") {
    const prior = beforeDoc.links.find(
      (l: OntologyLink) => l.name === change.entity,
    );
    if (prior !== undefined) reverse.prior_link = structuredClone(prior);
  }
  return reverse;
}

/**
 * Extract one CREATE POLICY statement from compiled RLS SQL: every statement
 * is emitted on its own line, so the deterministic statement for a policy is
 * the line that opens with its CREATE POLICY clause.
 */
function extractPolicyStatement(
  sql: string,
  policyName: string,
): string | undefined {
  const marker = `CREATE POLICY "${policyName}"`;
  for (const line of sql.split("\n")) {
    if (line.startsWith(marker)) return line;
  }
  return undefined;
}

/**
 * The SQL that creates a policy together with its table: row-level security
 * is switched on first. Re-running those two statements is harmless, so each
 * policy step of a new table carries them.
 */
function withRowSecurity(
  sql: string,
  table: string,
  policyStatement: string,
): string {
  return [...rowSecurityStatements(sql, table), policyStatement].join("\n");
}

/**
 * Build the FORWARD payload for one RLS policy change: the change metadata
 * PLUS, for added and modified policies, the complete deterministic TARGET
 * artefact — the generated CREATE POLICY statement compiled from the AFTER
 * document (its access claims and roles), without which the executor
 * receives only metadata and could not construct the policy. For a new table
 * the statements that switch row-level security on come first.
 */
function rlsForwardPayload(
  policy: { kind: string; policy_name: string; table: string },
  afterSql: string,
): Result<Record<string, unknown>> {
  const forward: Record<string, unknown> = {
    change_kind: policy.kind,
    policy_name: policy.policy_name,
    table: policy.table,
  };
  if (policy.kind !== "removed") {
    const statement = extractPolicyStatement(afterSql, policy.policy_name);
    if (statement === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `steps.rls_policy.${safeEcho(policy.policy_name)}.forward`,
          `the compiled RLS policies carry no statement for policy ${safeEcho(policy.policy_name)}`,
        ),
      );
    }
    forward.target_sql =
      policy.kind === "added"
        ? withRowSecurity(afterSql, policy.table, statement)
        : statement;
  }
  return ok(forward);
}

/**
 * Build the REVERSE payload for one RLS policy change: added <-> removed
 * inversion; removed and modified entries carry the complete PRIOR artefact
 * — the generated CREATE POLICY statement compiled from the BEFORE document
 * — because a policy's generation depends on document-level access claims
 * and roles that a prior entity definition alone does not capture. The prior
 * entity definition is retained as restoring context.
 */
function rlsReversePayload(
  policy: { kind: string; policy_name: string; table: string },
  beforeSql: string,
  beforeByTable: Map<string, OntologyDocument["entities"][number]>,
): Result<Record<string, unknown>> {
  const reverse: Record<string, unknown> = {
    change_kind:
      policy.kind === "added"
        ? "removed"
        : policy.kind === "removed"
          ? "added"
          : "modified",
    policy_name: policy.policy_name,
    table: policy.table,
  };
  if (policy.kind !== "added") {
    const prior = beforeByTable.get(policy.table);
    if (prior !== undefined) reverse.prior_entity = structuredClone(prior);
    const priorStatement = extractPolicyStatement(
      beforeSql,
      policy.policy_name,
    );
    if (priorStatement === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `steps.rls_policy.${safeEcho(policy.policy_name)}.reverse`,
          `the prior RLS policies carry no statement for policy ${safeEcho(policy.policy_name)}`,
        ),
      );
    }
    reverse.prior_sql =
      policy.kind === "removed"
        ? withRowSecurity(beforeSql, policy.table, priorStatement)
        : priorStatement;
  }
  return ok(reverse);
}

/**
 * Build the FORWARD payload for one MCP tool change: the change metadata
 * PLUS, for added and modified tools, the complete deterministic TARGET
 * artefact — the compiled tool descriptor from the AFTER document — without
 * which the executor receives only metadata and could not construct the tool.
 */
function mcpForwardPayload(
  tool: { kind: string; name: string; tool_kind: string },
  afterRead: readonly McpReadToolDescriptor[],
  afterKinetic: readonly McpKineticToolDescriptor[],
): Result<Record<string, unknown>> {
  const forward: Record<string, unknown> = {
    change_kind: tool.kind,
    name: tool.name,
    tool_kind: tool.tool_kind,
  };
  if (tool.kind !== "removed") {
    const pool =
      tool.tool_kind === "read"
        ? (afterRead as readonly { name: string }[])
        : (afterKinetic as readonly { name: string }[]);
    const target = pool.find((descriptor) => descriptor.name === tool.name);
    if (target === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `steps.mcp_tool.${safeEcho(tool.name)}.forward`,
          `the compiled MCP tools carry no descriptor for tool ${safeEcho(tool.name)}`,
        ),
      );
    }
    forward.target_tool = structuredClone(target);
  }
  return ok(forward);
}

/**
 * Build the REVERSE payload for one MCP tool change: added <-> removed
 * inversion; removed and modified entries carry the complete PRIOR artefact
 * — the compiled tool descriptor from the BEFORE document, whose allowed
 * roles derive from document-level access data — alongside the prior entity
 * or kinetic action definition the tool was compiled from.
 */
function mcpReversePayload(
  tool: { kind: string; name: string; tool_kind: string },
  beforeRead: readonly McpReadToolDescriptor[],
  beforeKinetic: readonly McpKineticToolDescriptor[],
  beforeDoc: OntologyDocument,
): Result<Record<string, unknown>> {
  const reverse: Record<string, unknown> = {
    change_kind:
      tool.kind === "added"
        ? "removed"
        : tool.kind === "removed"
          ? "added"
          : "modified",
    name: tool.name,
    tool_kind: tool.tool_kind,
  };
  if (tool.kind !== "added") {
    if (tool.tool_kind === "read") {
      const prefix = "read_";
      const prior = beforeDoc.entities.find(
        (e) => `${prefix}${deploySnakeCase(e.name)}` === tool.name,
      );
      if (prior !== undefined)
        reverse.prior_definition = structuredClone(prior);
    } else {
      const prior = beforeDoc.kinetic_actions.find(
        (a) => deploySnakeCase(a.name) === tool.name,
      );
      if (prior !== undefined)
        reverse.prior_definition = structuredClone(prior);
    }
    const pool =
      tool.tool_kind === "read"
        ? (beforeRead as readonly { name: string }[])
        : (beforeKinetic as readonly { name: string }[]);
    const priorTool = pool.find((descriptor) => descriptor.name === tool.name);
    if (priorTool === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `steps.mcp_tool.${safeEcho(tool.name)}.reverse`,
          `the prior MCP tools carry no descriptor for tool ${safeEcho(tool.name)}`,
        ),
      );
    }
    reverse.prior_tool = structuredClone(priorTool);
  }
  return ok(reverse);
}

/**
 * Diff two validated ontology documents into ONE deterministic deploy plan:
 * the schema migration (forward and reverse payloads per change), the RLS
 * policy diff, and the MCP tool diff, all code-point-sorted by `step_id`.
 * `plan_digest` covers the canonical serialisation of the plan body WITHOUT
 * `plan_digest` / `deployment_id`; `deployment_id` is derived from
 * `plan_digest` — both via the injected `DigestFn`, never from a clock or
 * random source. Every refusal is a typed `err(OntologyCodecError)` and a
 * refused migration emits no partial plan.
 */
export function planOntologyDeploy(
  before: Validated<OntologyDocument>,
  after: Validated<OntologyDocument>,
  options: OntologyDeployPlanOptions,
): Result<OntologyDeployPlan> {
  const opts = validateDeployOptions(
    options,
    "planOntologyDeploy.options",
    true,
    false,
    false,
  );
  if (!opts.success) return opts;
  const { isProxy, clock } = opts.value;
  const digestFn = opts.value.digest as DigestFn;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "planOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  const beforeDoc = validateDeployDoc(before, "before", isProxy);
  if (!beforeDoc.success) return beforeDoc;
  const afterDoc = validateDeployDoc(after, "after", isProxy);
  if (!afterDoc.success) return afterDoc;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "planOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  // Composed artefact 1: the schema migration (forward and reverse payloads).
  const migration = diffOntologyMigrations(beforeDoc.value, afterDoc.value, {
    isProxy,
    allowDestructive: deriveDestructiveAllowances(
      beforeDoc.value.value,
      afterDoc.value.value,
    ),
  });
  if (!migration.success) return migration;
  // Composed artefact 2 + 3: the RLS policy and MCP tool diff.
  const changePlan = planOntologyChange(before, after, { isProxy });
  if (!changePlan.success) return changePlan;
  // The RLS and MCP step payloads carry the complete generated artefacts, so
  // compile them for BOTH documents — the compiled outputs are deterministic
  // functions of the (already validated) documents, and `planOntologyChange`
  // has already compiled the very same sources successfully.
  const afterRls = compilePostgresRlsPolicies(afterDoc.value, { isProxy });
  if (!afterRls.success) return afterRls;
  const beforeRls = compilePostgresRlsPolicies(beforeDoc.value, { isProxy });
  if (!beforeRls.success) return beforeRls;
  const afterReadTools = compileMcpReadTools(afterDoc.value, { isProxy });
  if (!afterReadTools.success) return afterReadTools;
  const beforeReadTools = compileMcpReadTools(beforeDoc.value, { isProxy });
  if (!beforeReadTools.success) return beforeReadTools;
  const afterKineticTools = compileMcpKineticTools(afterDoc.value, { isProxy });
  if (!afterKineticTools.success) return afterKineticTools;
  const beforeKineticTools = compileMcpKineticTools(beforeDoc.value, {
    isProxy,
  });
  if (!beforeKineticTools.success) return beforeKineticTools;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "planOntologyDeploy",
    );
    if (!budget.success) return budget;
  }

  const steps: OntologyDeployStep[] = [];
  const seenStepIds = new Set<string>();
  const pushStep = (
    kind: OntologyDeployStepKind,
    stepId: string,
    forward: Record<string, unknown>,
    reverse: Record<string, unknown>,
  ): Result<null> => {
    // Bound the plan BEFORE appending: a plan exceeding MAX_DEPLOY_STEPS
    // could never be serialised or applied (decodePlan refuses it), so
    // planning must refuse it here instead of returning an unusable plan.
    if (steps.length >= MAX_DEPLOY_STEPS) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "steps",
          `plan would carry ${steps.length + 1} steps, exceeding MAX_DEPLOY_STEPS (${MAX_DEPLOY_STEPS})`,
        ),
      );
    }
    let unique = stepId;
    let occurrence = 0;
    while (seenStepIds.has(unique)) {
      occurrence += 1;
      unique = `${stepId}#${occurrence}`;
    }
    const serialised = serializeBriefJson({ forward, reverse });
    if (serialised.length > MAX_STEP_CONTENT_BYTES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          `steps.${unique}`,
          `step payload serialises to ${serialised.length} characters, exceeding MAX_STEP_CONTENT_BYTES (${MAX_STEP_CONTENT_BYTES})`,
        ),
      );
    }
    seenStepIds.add(unique);
    steps.push({ step_id: unique, kind, forward, reverse });
    return ok(null);
  };
  for (const change of migration.value.changes) {
    const pushed = pushStep(
      "migration",
      `${deployPhase("migration", change.kind)}:migration:${change.kind}:${change.entity}:${change.tableId}${change.field !== undefined ? `:${change.field}` : ""}`,
      migrationForwardPayload(change, afterDoc.value.value),
      migrationReversePayload(change, beforeDoc.value.value),
    );
    if (!pushed.success) return pushed;
  }
  const beforeByTable = new Map<string, OntologyDocument["entities"][number]>();
  for (const entity of beforeDoc.value.value.entities) {
    beforeByTable.set(deploySnakeCase(entity.name), entity);
  }
  for (const policy of changePlan.value.rls_policies) {
    const forward = rlsForwardPayload(policy, afterRls.value);
    if (!forward.success) return forward;
    const reverse = rlsReversePayload(policy, beforeRls.value, beforeByTable);
    if (!reverse.success) return reverse;
    const pushed = pushStep(
      "rls_policy",
      `${deployPhase("rls_policy", policy.kind, policy.policy_name)}:rls_policy:${policy.policy_name}:${policy.table}:${policy.kind}`,
      forward.value,
      reverse.value,
    );
    if (!pushed.success) return pushed;
  }
  for (const tool of changePlan.value.mcp_tools) {
    const forward = mcpForwardPayload(
      tool,
      afterReadTools.value,
      afterKineticTools.value,
    );
    if (!forward.success) return forward;
    const reverse = mcpReversePayload(
      tool,
      beforeReadTools.value,
      beforeKineticTools.value,
      beforeDoc.value.value,
    );
    if (!reverse.success) return reverse;
    const pushed = pushStep(
      "mcp_tool",
      `${deployPhase("mcp_tool", tool.kind)}:mcp_tool:${tool.name}:${tool.tool_kind}:${tool.kind}`,
      forward.value,
      reverse.value,
    );
    if (!pushed.success) return pushed;
  }
  steps.sort((a, b) => compareCodePoint(a.step_id, b.step_id));
  const status: "unchanged" | "changed" =
    steps.length === 0 ? "unchanged" : "changed";
  const body = { schema_version: "1.0" as const, status, steps };
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "planOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  const planDigest = runDigest(
    digestFn,
    serializeBriefJson(body),
    "plan_digest",
    isProxy,
  );
  if (!planDigest.success) return planDigest;
  const deploymentId = runDigest(
    digestFn,
    serializeBriefJson({ plan_digest: planDigest.value }),
    "deployment_id",
    isProxy,
  );
  if (!deploymentId.success) return deploymentId;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "planOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      status,
      steps: Object.freeze(steps.map((step) => Object.freeze(step))),
      plan_digest: planDigest.value,
      deployment_id: deploymentId.value,
    }) as OntologyDeployPlan,
  );
}

// ---------------------------------------------------------------------------
// Public: applyOntologyDeploy
// ---------------------------------------------------------------------------

/**
 * Execute a deploy plan through the injected executor port while
 * journalling every transition through the injected journal port. Re-invoked
 * with the same `deployment_id` and `plan_digest` after an interrupted apply
 * (a `started`-without-`completed` or `failed` step), it resumes from the
 * first incomplete step; it refuses when `plan_digest` differs from the
 * journal. Any executor or journal failure records a `failed` entry (when
 * applicable) and returns `err(OntologyCodecError)` — never partial success.
 */
export function applyOntologyDeploy(
  plan: unknown,
  options: OntologyDeployApplyOptions,
): Result<OntologyDeployApplyReport> {
  const opts = validateDeployOptions(
    options,
    "applyOntologyDeploy.options",
    true,
    true,
    true,
  );
  if (!opts.success) return opts;
  const { isProxy, clock } = opts.value;
  const digestFn = opts.value.digest as DigestFn;
  const journal = opts.value.journal as DeployJournalPort;
  const executor = opts.value.executor as DeployStepExecutorPort;
  const decoded = decodePlan(plan, isProxy, digestFn, true);
  if (!decoded.success) return decoded;
  const decodedPlan = decoded.value;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "applyOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  const read = runPort(
    () => journal.read(),
    "journal read",
    "journal.read",
    isProxy,
  );
  if (!read.success) return read;
  const sparseCheck = refuseSparseJournal(
    read.value,
    "journal",
    isProxy,
    MAX_JOURNAL_ENTRIES,
  );
  if (!sparseCheck.success) return sparseCheck;
  const entriesArr = readDenseArray(
    read.value,
    MAX_JOURNAL_ENTRIES,
    "journal",
    isProxy,
  );
  if (!entriesArr.success) return entriesArr;
  const entries: DeployJournalEntry[] = [];
  for (let i = 0; i < entriesArr.value.length; i++) {
    const entry = decodeJournalEntry(
      entriesArr.value[i],
      `journal[${i}]`,
      isProxy,
    );
    if (!entry.success) return entry;
    entries.push(entry.value);
  }
  const analysis = analyzeJournal(entries, decodedPlan);
  if (!analysis.success) return analysis;
  if (analysis.value.reverseLatest.size > 0) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        "journal",
        "journal already carries rollback entries; a rolled-back deployment is not re-applied through the same journal",
      ),
    );
  }
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "applyOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  const resumedFrom = firstIncompleteStep(
    analysis.value,
    decodedPlan.steps.length,
  );
  const completed: string[] = [];
  // Journal capacity tracking: the bound is enforced BEFORE every append
  // (see appendJournalEntry) so the journal can never become unreadable.
  let journalCount = entries.length;
  for (let i = resumedFrom; i < decodedPlan.steps.length; i++) {
    if (clock !== undefined) {
      const budget = checkBudget(
        clock,
        MAX_DEPLOY_BUDGET_MS,
        "applyOntologyDeploy",
      );
      if (!budget.success) return budget;
    }
    const step = decodedPlan.steps[i];
    // The in-flight `started` from the interrupted apply already covers this
    // step; appending another would be a duplicate journal entry.
    // Reserve room for BOTH the `started` entry (when one is appended) and
    // this step's terminal entry BEFORE any append or effect, so a journal at
    // the bound never records a `started` it cannot close.
    const needed = analysis.value.forwardLatest.get(i) === "started" ? 1 : 2;
    if (journalCount + needed > MAX_JOURNAL_ENTRIES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "journal.append",
          `journal has no room to record step ${i}; MAX_JOURNAL_ENTRIES (${MAX_JOURNAL_ENTRIES}) would be exceeded`,
        ),
      );
    }
    if (analysis.value.forwardLatest.get(i) !== "started") {
      const started = appendJournalEntry(
        journal,
        {
          deployment_id: decodedPlan.deployment_id,
          plan_digest: decodedPlan.plan_digest,
          step_index: i,
          step_id: step.step_id,
          status: "started",
          phase: "forward",
        },
        isProxy,
        journalCount,
      );
      if (!started.success) return started;
      journalCount += 1;
    }
    const executed = runPort(
      () => executor.execute(step, "forward"),
      "executor",
      `steps[${i}]`,
      isProxy,
    );
    if (!executed.success) {
      const failed = appendJournalEntry(
        journal,
        {
          deployment_id: decodedPlan.deployment_id,
          plan_digest: decodedPlan.plan_digest,
          step_index: i,
          step_id: step.step_id,
          status: "failed",
          phase: "forward",
        },
        isProxy,
        journalCount,
      );
      if (!failed.success) return failed;
      return executed;
    }
    const completedEntry = appendJournalEntry(
      journal,
      {
        deployment_id: decodedPlan.deployment_id,
        plan_digest: decodedPlan.plan_digest,
        step_index: i,
        step_id: step.step_id,
        status: "completed",
        phase: "forward",
      },
      isProxy,
      journalCount,
    );
    if (!completedEntry.success) return completedEntry;
    journalCount += 1;
    completed.push(step.step_id);
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      deployment_id: decodedPlan.deployment_id,
      plan_digest: decodedPlan.plan_digest,
      status: entries.length === 0 ? "applied" : "resumed",
      resumed_from: resumedFrom,
      completed: Object.freeze(completed),
    }) as OntologyDeployApplyReport,
  );
}

// ---------------------------------------------------------------------------
// Public: rollbackOntologyDeploy
// ---------------------------------------------------------------------------

/**
 * Roll back a deploy by `deployment_id`: every step whose latest journal
 * status is `completed` is executed through the executor port with its
 * REVERSE payload, in reverse step order, while journal entries are
 * recorded. Refuses when `plan_digest` differs from the journal. Any
 * executor or journal failure records a `failed` entry (when applicable)
 * and returns `err(OntologyCodecError)` — never partial success.
 */
export function rollbackOntologyDeploy(
  plan: unknown,
  options: OntologyDeployRollbackOptions,
): Result<OntologyDeployRollbackReport> {
  const opts = validateDeployOptions(
    options,
    "rollbackOntologyDeploy.options",
    true,
    true,
    true,
  );
  if (!opts.success) return opts;
  const { isProxy, clock } = opts.value;
  const digestFn = opts.value.digest as DigestFn;
  const journal = opts.value.journal as DeployJournalPort;
  const executor = opts.value.executor as DeployStepExecutorPort;
  const decoded = decodePlan(plan, isProxy, digestFn, true);
  if (!decoded.success) return decoded;
  const decodedPlan = decoded.value;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "rollbackOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  const read = runPort(
    () => journal.read(),
    "journal read",
    "journal.read",
    isProxy,
  );
  if (!read.success) return read;
  const sparseCheck = refuseSparseJournal(
    read.value,
    "journal",
    isProxy,
    MAX_JOURNAL_ENTRIES,
  );
  if (!sparseCheck.success) return sparseCheck;
  const entriesArr = readDenseArray(
    read.value,
    MAX_JOURNAL_ENTRIES,
    "journal",
    isProxy,
  );
  if (!entriesArr.success) return entriesArr;
  const entries: DeployJournalEntry[] = [];
  for (let i = 0; i < entriesArr.value.length; i++) {
    const entry = decodeJournalEntry(
      entriesArr.value[i],
      `journal[${i}]`,
      isProxy,
    );
    if (!entry.success) return entry;
    entries.push(entry.value);
  }
  const analysis = analyzeJournal(entries, decodedPlan);
  if (!analysis.success) return analysis;
  if (clock !== undefined) {
    const budget = checkBudget(
      clock,
      MAX_DEPLOY_BUDGET_MS,
      "rollbackOntologyDeploy",
    );
    if (!budget.success) return budget;
  }
  // Steps to roll back: forward-completed AND not yet reverse-completed.
  // A step whose ROLLBACK previously failed (reverse status `failed`) or was
  // interrupted (reverse status `started`) is retried, never skipped.
  const completedIndexes: number[] = [];
  for (let i = 0; i < decodedPlan.steps.length; i++) {
    if (
      (analysis.value.forwardLatest.get(i) === "completed" ||
        analysis.value.forwardLatest.get(i) === "started") &&
      analysis.value.reverseLatest.get(i) !== "completed"
    ) {
      completedIndexes.push(i);
    }
  }
  const rolledBack: string[] = [];
  // Journal capacity tracking: the bound is enforced BEFORE every append
  // (see appendJournalEntry) so a rollback can never push the journal past
  // MAX_JOURNAL_ENTRIES and make it unreadable for the next invocation.
  let journalCount = entries.length;
  for (let position = completedIndexes.length - 1; position >= 0; position--) {
    if (clock !== undefined) {
      const budget = checkBudget(
        clock,
        MAX_DEPLOY_BUDGET_MS,
        "rollbackOntologyDeploy",
      );
      if (!budget.success) return budget;
    }
    const index = completedIndexes[position];
    const step = decodedPlan.steps[index];
    // The in-flight `started` from the interrupted rollback already covers
    // this step; appending another would be a duplicate journal entry.
    // Reserve room for BOTH the `started` entry (when one is appended) and
    // this step's terminal entry BEFORE any append or effect, so a journal at
    // the bound never records a `started` it cannot close.
    const needed =
      analysis.value.reverseLatest.get(index) === "started" ? 1 : 2;
    if (journalCount + needed > MAX_JOURNAL_ENTRIES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          "journal.append",
          `journal has no room to record step ${index}; MAX_JOURNAL_ENTRIES (${MAX_JOURNAL_ENTRIES}) would be exceeded`,
        ),
      );
    }
    if (analysis.value.reverseLatest.get(index) !== "started") {
      const started = appendJournalEntry(
        journal,
        {
          deployment_id: decodedPlan.deployment_id,
          plan_digest: decodedPlan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "started",
          phase: "reverse",
        },
        isProxy,
        journalCount,
      );
      if (!started.success) return started;
      journalCount += 1;
    }
    const executed = runPort(
      () => executor.execute(step, "reverse"),
      "executor",
      `steps[${index}]`,
      isProxy,
    );
    if (!executed.success) {
      const failed = appendJournalEntry(
        journal,
        {
          deployment_id: decodedPlan.deployment_id,
          plan_digest: decodedPlan.plan_digest,
          step_index: index,
          step_id: step.step_id,
          status: "failed",
          phase: "reverse",
        },
        isProxy,
        journalCount,
      );
      if (!failed.success) return failed;
      return executed;
    }
    const completedEntry = appendJournalEntry(
      journal,
      {
        deployment_id: decodedPlan.deployment_id,
        plan_digest: decodedPlan.plan_digest,
        step_index: index,
        step_id: step.step_id,
        status: "completed",
        phase: "reverse",
      },
      isProxy,
      journalCount,
    );
    if (!completedEntry.success) return completedEntry;
    journalCount += 1;
    rolledBack.push(step.step_id);
  }
  return ok(
    Object.freeze({
      schema_version: "1.0",
      deployment_id: decodedPlan.deployment_id,
      plan_digest: decodedPlan.plan_digest,
      status: "rolled_back",
      rolled_back: Object.freeze(rolledBack),
    }) as OntologyDeployRollbackReport,
  );
}

// ---------------------------------------------------------------------------
// Public: serializeOntologyDeployPlan
// ---------------------------------------------------------------------------

/**
 * Serialise a validated deploy plan deterministically: strict descriptor-only
 * plan decoding, code-point-sorted keys, trailing newline, byte-stable.
 */
export function serializeOntologyDeployPlan(
  plan: unknown,
  options: SerializeOntologyDeployPlanOptions,
): Result<string> {
  const opts = validateDeployOptions(
    options,
    "serializeOntologyDeployPlan.options",
    false,
    false,
    false,
  );
  if (!opts.success) return opts;
  const decoded = decodePlan(plan, opts.value.isProxy, () => "", false);
  if (!decoded.success) return decoded;
  return ok(
    `${serializeBriefJson({
      schema_version: decoded.value.schema_version,
      status: decoded.value.status,
      steps: decoded.value.steps,
      plan_digest: decoded.value.plan_digest,
      deployment_id: decoded.value.deployment_id,
    })}\n`,
  );
}
