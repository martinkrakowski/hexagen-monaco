// packages/ontology/src/core/BlastRadiusPolicy.ts
//
// Decision D12: the tiered blast-radius policy evaluator. Given an
// `OntologyChangePlanReport` (HXO17) and a list of approved overrides, this
// module produces a deterministic verdict (`"blocked"` or `"reported"`), the
// active blocks, the non-blocking reported items, and deterministic audit
// entries for every applied override.
//
// ZERO Node, filesystem, or network imports — this file is pure core.
// `BlastRadiusAuditLogPort` is a TYPE ONLY: no I/O or log writing happens in
// this slice.
//
// Hostile-input boundary (mirrors OntologyCodec.ts):
// - every public entry point validates its `options` bag via
//   `validateOptions(..., true)` (requiring the `isProxy` detector),
// - all untrusted inputs go through `proxyGate`, `readPlainObject`,
//   `readOwnDataProperty`, `readDenseArray`, and `readBoundedString`,
// - accessors are never invoked, sparse arrays and array-likes are refused,
//   prototype-polluting keys are rejected before any descriptor read,
// - `MAX_OVERRIDES` and `MAX_POLICY_BUDGET_MS` are enforced via
//   `buildClock` / `checkBudget`,
// - the evaluator NEVER throws: it returns a typed `Result`.
//
// Byte-stability: every output array is sorted with `compareCodePoint` over an
// explicit tuple (see `compareBlastRadius*` below). Numeric tuple fields are
// serialised with `JSON.stringify` (deterministic for finite numbers) and
// boolean tuple fields map to the fixed representations "0" / "1"; serialise
// via `serializeBriefJson` (code-point-sorted object keys).

import type {
  IsProxyDetector,
  OntologyCodecErrorCode,
  Result,
} from "./OntologyAst.js";
import { OntologyCodecError, err, ok } from "./OntologyAst.js";
import { buildClock, checkBudget, validateOptions } from "./LinkProposals.js";
import type { ChangeConsequenceKind } from "./OntologyChangePlan.js";
import {
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_NODES,
  compareCodePoint,
  proxyGate,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
} from "./OntologyCodec.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Cost bounds
// ---------------------------------------------------------------------------

/** Hard cap on the number of approved overrides accepted per evaluation. */
export const MAX_OVERRIDES = 64;

/** Hard cap on the wall-clock milliseconds the evaluator may consume. */
export const MAX_POLICY_BUDGET_MS = 2_000;

/**
 * D15: hard cap on the number of entries in an untrusted `coverage` map
 * (`evaluateBlastRadiusPolicy.options.coverage`).
 */
export const MAX_COVERAGE_ENTRIES = 64;

/**
 * D15: explicit per-language extractor coverage. Anything other than
 * "covered" is an unknown import edge, never a clean bill.
 */
export type ExtractorCoverageStatus = "covered" | "partial" | "none";

/** The coverage statuses an untrusted `coverage` value may carry. */
const COVERAGE_STATUSES: ReadonlySet<string> = new Set([
  "covered",
  "partial",
  "none",
]);

/** The change kinds an `unknown_edge` reported entry may carry. */
const UNKNOWN_EDGE_KINDS: ReadonlySet<string> = new Set(["partial", "none"]);

/**
 * Hard cap on the number of entries in any single plan-report array. Not part
 * of the public contract — it bounds per-array work before iteration.
 */
const MAX_PLAN_ENTRIES = 128;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Status of a blast-radius verdict: the change is blocked or merely reported. */
export type BlastRadiusVerdictStatus = "blocked" | "reported";

/** The block categories a blast-radius override may lift. */
export type BlastRadiusBlockKind =
  | "widened_access_group"
  | "approval_gate_removed"
  | "new_destructive_migration"
  | "weakened_tenant_rls"
  | "unknown_consequence_kind";

/** One approved blast-radius override (an untrusted input record). */
export interface BlastRadiusOverride {
  readonly kind: BlastRadiusBlockKind;
  readonly subject: string;
  readonly client_approver: string;
  readonly maintainer: string;
  readonly reason: string;
  readonly expires_at: number;
}

/** One active (or lifted) blast-radius block. */
export interface BlastRadiusBlockEntry {
  readonly kind: BlastRadiusBlockKind;
  readonly subject: string;
  readonly detail: string;
  readonly overridden: boolean;
}

/** One non-blocking item the change touches. */
export interface BlastRadiusReportedEntry {
  readonly category:
    | "artefact"
    | "rls_policy"
    | "mcp_tool"
    | "kinetic_action"
    | "certified_element"
    | "unknown_edge";
  readonly name: string;
  readonly change_kind: string;
}

/** One deterministic audit record for an APPLIED override. */
export interface BlastRadiusAuditEntry {
  readonly kind: BlastRadiusBlockKind;
  readonly subject: string;
  readonly client_approver: string;
  readonly maintainer: string;
  readonly reason: string;
  readonly expires_at: number;
  readonly evaluated_at: number;
}

/**
 * Port for persisting blast-radius audit entries. TYPE ONLY in this slice —
 * no implementation, no I/O, no log writing.
 */
export type BlastRadiusAuditLogPort = {
  readonly write: (entry: BlastRadiusAuditEntry) => Result<void>;
};

/** Options for `evaluateBlastRadiusPolicy` — `isProxy` is REQUIRED. */
export interface BlastRadiusPolicyOptions {
  readonly isProxy: IsProxyDetector;
  /** Injected clock (epoch ms); REQUIRED, the domain has no ambient clock. */
  readonly now: () => number;
  /**
   * D15: optional untrusted per-language extractor coverage. When present,
   * every entry other than "covered" is an unknown import edge: it is
   * reported (never "no dependents") and requires human sign-off.
   */
  readonly coverage?: Readonly<Record<string, ExtractorCoverageStatus>>;
}

/** Options for `serializeBlastRadiusVerdict` — `isProxy` is REQUIRED. */
export interface SerializeBlastRadiusVerdictOptions {
  readonly isProxy: IsProxyDetector;
}

/** The full read-only blast-radius verdict. */
export interface BlastRadiusVerdict {
  readonly schema_version: "1.0";
  readonly verdict: BlastRadiusVerdictStatus;
  readonly blocks: readonly BlastRadiusBlockEntry[];
  readonly reported: readonly BlastRadiusReportedEntry[];
  readonly audit_entries: readonly BlastRadiusAuditEntry[];
  /**
   * D15: present (and true) exactly when `reported` contains at least one
   * "unknown_edge" entry; omitted otherwise so existing HXO23 verdicts stay
   * byte-identical.
   */
  readonly requires_human_sign_off?: true;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const BLOCK_KINDS: ReadonlySet<string> = new Set([
  "widened_access_group",
  "approval_gate_removed",
  "new_destructive_migration",
  "weakened_tenant_rls",
  "unknown_consequence_kind",
]);

const CONSEQUENCE_KINDS: ReadonlySet<string> = new Set([
  "widened_access_group",
  "approval_gate_removed",
  "new_destructive_migration",
]);

const CHANGE_KINDS: ReadonlySet<string> = new Set([
  "added",
  "modified",
  "removed",
]);

const RLS_BLOCKING_KINDS: ReadonlySet<string> = new Set([
  "removed",
  "modified",
]);

const REPORTED_CATEGORIES: ReadonlySet<string> = new Set([
  "artefact",
  "rls_policy",
  "mcp_tool",
  "kinetic_action",
  "certified_element",
  "unknown_edge",
]);

const CERTIFIED_ELEMENT_KINDS: ReadonlySet<string> = new Set([
  "entity",
  "property",
  "link",
  "kinetic_action",
]);

const CERTIFIED_REASON_KINDS: ReadonlySet<string> = new Set([
  "changed",
  "removed",
]);

const PLAN_REQUIRED_FIELDS: readonly string[] = [
  "schema_version",
  "status",
  "artefacts",
  "rls_policies",
  "mcp_tools",
  "kinetic_actions",
  "certified_elements",
  "consequences",
];

const VERDICT_REQUIRED_FIELDS: readonly string[] = [
  "schema_version",
  "verdict",
  "blocks",
  "reported",
  "audit_entries",
];

/** Mutable node counter threaded through the verdict deep copy. */
interface NodeCounter {
  count: number;
}

function refuse(
  code: OntologyCodecErrorCode,
  path: string,
  message: string,
): Result<never> {
  return err(new OntologyCodecError(code, path, message));
}

/** Read a non-empty, non-whitespace-only bounded string field. */
function readNonEmptyField(
  record: Readonly<Record<string, unknown>>,
  key: string,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<string> {
  const value = record[key];
  const str = readBoundedString(value, `${path}.${key}`, isProxy);
  if (!str.success) return str;
  if (str.value.trim().length === 0) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `${path}.${key}`,
      `string at ${path}.${key} is empty or whitespace-only`,
    );
  }
  return str;
}

/** Read an enum-valued string field (exact match against `allowed`). */
function readEnumField(
  record: Readonly<Record<string, unknown>>,
  key: string,
  allowed: ReadonlySet<string>,
  path: string,
): Result<string> {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `${path}.${key}`,
      `expected a non-empty string at ${path}.${key}, got ${
        value === null ? "null" : typeof value
      }`,
    );
  }
  if (!allowed.has(value)) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `${path}.${key}`,
      `value "${safeEcho(value)}" at ${path}.${key} is not one of ${[...allowed]
        .sort()
        .join(", ")}`,
    );
  }
  return ok(value);
}

/** Read a finite-number field (NaN and Infinity are refused). */
function readFiniteNumberField(
  record: Readonly<Record<string, unknown>>,
  key: string,
  path: string,
): Result<number> {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `${path}.${key}`,
      `expected a finite number at ${path}.${key}, got ${
        value === null ? "null" : typeof value
      }`,
    );
  }
  return ok(value);
}

/** Read one validated plan array field as a dense array. */
function readPlanArrayField(
  record: Readonly<Record<string, unknown>>,
  key: string,
  isProxy: IsProxyDetector,
): Result<readonly unknown[]> {
  const value = record[key];
  if (value === undefined) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `plan.${key}`,
      `missing required field "${key}" at plan.${key}`,
    );
  }
  return readDenseArray(value, MAX_PLAN_ENTRIES, `plan.${key}`, isProxy);
}

/** Fixed representation of a numeric tuple field (deterministic for finite numbers). */
function numericKey(value: number): string {
  return JSON.stringify(value);
}

/** Fixed representation of a boolean tuple field: false -> "0", true -> "1". */
function booleanKey(value: boolean): string {
  return value ? "1" : "0";
}

/** Validate one untrusted consequence entry and classify it into blocks. */
function readConsequenceBlock(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<BlastRadiusBlockEntry> {
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  // A consequence `kind` may be ANY non-empty string: an unknown kind is not
  // treated as "reported" — it blocks by default (fail closed).
  const kind = readNonEmptyField(record, "kind", path, isProxy);
  if (!kind.success) return kind;
  const subject = readNonEmptyField(record, "subject", path, isProxy);
  if (!subject.success) return subject;
  const detail = readNonEmptyField(record, "detail", path, isProxy);
  if (!detail.success) return detail;
  const blockKind: BlastRadiusBlockKind = CONSEQUENCE_KINDS.has(kind.value)
    ? (kind.value as ChangeConsequenceKind)
    : "unknown_consequence_kind";
  return ok({
    kind: blockKind,
    subject: subject.value,
    detail: detail.value,
    overridden: false,
  });
}

/** Validate one RLS blast entry and classify it (block or reported). */
function readRlsEntry(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<{
  block?: BlastRadiusBlockEntry;
  reported?: BlastRadiusReportedEntry;
}> {
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  const policyName = readNonEmptyField(record, "policy_name", path, isProxy);
  if (!policyName.success) return policyName;
  const table = readNonEmptyField(record, "table", path, isProxy);
  if (!table.success) return table;
  const kind = readEnumField(record, "kind", CHANGE_KINDS, path);
  if (!kind.success) return kind;
  if (RLS_BLOCKING_KINDS.has(kind.value)) {
    // Deterministic detail built from the validated policy fields.
    return ok({
      block: {
        kind: "weakened_tenant_rls",
        subject: policyName.value,
        detail: `${kind.value} rls policy ${policyName.value} on table ${table.value}`,
        overridden: false,
      },
    });
  }
  return ok({
    reported: {
      category: "rls_policy",
      name: policyName.value,
      change_kind: kind.value,
    },
  });
}

/** Validate one certified-element blast entry into a reported entry. */
function readCertifiedReported(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<BlastRadiusReportedEntry> {
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  const elementKind = readEnumField(
    record,
    "element_kind",
    CERTIFIED_ELEMENT_KINDS,
    path,
  );
  if (!elementKind.success) return elementKind;
  const name = readNonEmptyField(record, "name", path, isProxy);
  if (!name.success) return name;
  const statusBefore = readEnumField(
    record,
    "status_before",
    new Set(["certified"]),
    path,
  );
  if (!statusBefore.success) return statusBefore;
  const reason = readEnumField(record, "reason", CERTIFIED_REASON_KINDS, path);
  if (!reason.success) return reason;
  return ok({
    category: "certified_element",
    name: name.value,
    change_kind: reason.value,
  });
}

/** Read one untrusted override record through the trust boundary. */
function readOverride(
  raw: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<BlastRadiusOverride> {
  const plain = readPlainObject(raw, 8, path, isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  const kind = readEnumField(record, "kind", BLOCK_KINDS, path);
  if (!kind.success) return kind;
  const subject = readNonEmptyField(record, "subject", path, isProxy);
  if (!subject.success) return subject;
  const clientApprover = readNonEmptyField(
    record,
    "client_approver",
    path,
    isProxy,
  );
  if (!clientApprover.success) return clientApprover;
  const maintainer = readNonEmptyField(record, "maintainer", path, isProxy);
  if (!maintainer.success) return maintainer;
  if (clientApprover.value === maintainer.value) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      `${path}.maintainer`,
      `maintainer at ${path}.maintainer must differ from client_approver`,
    );
  }
  const reason = readNonEmptyField(record, "reason", path, isProxy);
  if (!reason.success) return reason;
  const expiresAt = readFiniteNumberField(record, "expires_at", path);
  if (!expiresAt.success) return expiresAt;
  return ok({
    kind: kind.value as BlastRadiusBlockKind,
    subject: subject.value,
    client_approver: clientApprover.value,
    maintainer: maintainer.value,
    reason: reason.value,
    expires_at: expiresAt.value,
  });
}

// ---------------------------------------------------------------------------
// evaluateBlastRadiusPolicy
// ---------------------------------------------------------------------------

/**
 * Evaluate the tiered blast-radius policy for an HXO17 change-plan report.
 * Pure and environment-agnostic: no I/O, no logging (the audit log port is a
 * type only), deterministic output order, and a typed refusal for every
 * hostile or malformed input.
 */
export function evaluateBlastRadiusPolicy(
  plan: unknown,
  overrides: unknown,
  options: BlastRadiusPolicyOptions,
): Result<BlastRadiusVerdict> {
  const opts = validateOptions(
    options,
    "evaluateBlastRadiusPolicy.options",
    true,
  );
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;
  // The domain never reads the ambient wall clock: the caller injects it.
  if (typeof opts.value.now !== "function") {
    return refuse(
      "HOSTILE_INPUT",
      "evaluateBlastRadiusPolicy.options.now",
      "evaluateBlastRadiusPolicy.options.now must be an injected clock function",
    );
  }
  const clock = buildClock(opts.value.now);
  if (!clock.success) return clock;
  const budgetCheck = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetCheck.success) return budgetCheck;

  // --- plan -------------------------------------------------------------
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    return refuse(
      "HOSTILE_INPUT",
      "plan",
      `expected a plan object at plan, got ${
        plan === null ? "null" : Array.isArray(plan) ? "an array" : typeof plan
      }`,
    );
  }
  const planGate = proxyGate(plan, "plan", isProxy);
  if (planGate) return err(planGate);
  const planPlain = readPlainObject(plan, MAX_OBJECT_FIELDS, "plan", isProxy);
  if (!planPlain.success) return planPlain;
  const planRecord = planPlain.value.record;
  for (const key of PLAN_REQUIRED_FIELDS) {
    const field = readOwnDataProperty(plan, key, `plan.${key}`, isProxy);
    if (!field.success) return field;
    if (field.value === undefined) {
      return refuse(
        "MALFORMED_ONTOLOGY",
        `plan.${key}`,
        `missing required field "${key}" at plan.${key}`,
      );
    }
  }
  const schemaVersion = planRecord["schema_version"];
  if (schemaVersion !== "1.0") {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "plan.schema_version",
      `schema_version at plan.schema_version must be "1.0", got ${safeEcho(schemaVersion)}`,
    );
  }
  const status = planRecord["status"];
  if (status !== "unchanged" && status !== "changed") {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "plan.status",
      `status at plan.status must be "unchanged" or "changed", got ${safeEcho(status)}`,
    );
  }
  const budgetPlan1 = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetPlan1.success) return budgetPlan1;

  // --- plan arrays --------------------------------------------------------
  const artifactsRaw = readPlanArrayField(planRecord, "artefacts", isProxy);
  if (!artifactsRaw.success) return artifactsRaw;
  const rlsRaw = readPlanArrayField(planRecord, "rls_policies", isProxy);
  if (!rlsRaw.success) return rlsRaw;
  const mcpRaw = readPlanArrayField(planRecord, "mcp_tools", isProxy);
  if (!mcpRaw.success) return mcpRaw;
  const kineticRaw = readPlanArrayField(planRecord, "kinetic_actions", isProxy);
  if (!kineticRaw.success) return kineticRaw;
  const certifiedRaw = readPlanArrayField(
    planRecord,
    "certified_elements",
    isProxy,
  );
  if (!certifiedRaw.success) return certifiedRaw;
  const consequencesRaw = readPlanArrayField(
    planRecord,
    "consequences",
    isProxy,
  );
  if (!consequencesRaw.success) return consequencesRaw;
  const budgetPlan2 = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetPlan2.success) return budgetPlan2;

  // --- overrides ----------------------------------------------------------
  const overridesDense = readDenseArray(
    overrides,
    MAX_OVERRIDES,
    "overrides",
    isProxy,
  );
  if (!overridesDense.success) return overridesDense;
  const budgetOverrides1 = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetOverrides1.success) return budgetOverrides1;
  const approved: BlastRadiusOverride[] = [];
  for (let i = 0; i < overridesDense.value.length; i++) {
    const override = readOverride(
      overridesDense.value[i],
      `overrides[${i}]`,
      isProxy,
    );
    if (!override.success) return override;
    approved.push(override.value);
    const tick = checkBudget(
      clock.value,
      MAX_POLICY_BUDGET_MS,
      "evaluateBlastRadiusPolicy",
    );
    if (!tick.success) return tick;
  }
  const budgetOverrides2 = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetOverrides2.success) return budgetOverrides2;

  // --- coverage (D15) -----------------------------------------------------
  // An untrusted per-language coverage map: anything other than "covered" is
  // an unknown import edge — reported deterministically, never treated as
  // "no dependents", and always requiring human sign-off.
  const unknownEdges: BlastRadiusReportedEntry[] = [];
  const coverageField = readOwnDataProperty(
    options,
    "coverage",
    "evaluateBlastRadiusPolicy.options.coverage",
    isProxy,
  );
  if (!coverageField.success) return coverageField;
  if (coverageField.value !== undefined) {
    const rawCoverage = coverageField.value;
    // Fail-closed Proxy gate BEFORE any shape inspection: a revoked or
    // trap-throwing Proxy must surface as a typed HOSTILE_INPUT refusal, not
    // as an exception from Array.isArray / typeof reflection.
    const gate = proxyGate(
      rawCoverage,
      "evaluateBlastRadiusPolicy.options.coverage",
      isProxy,
    );
    if (gate) return err(gate);
    if (
      rawCoverage === null ||
      typeof rawCoverage !== "object" ||
      Array.isArray(rawCoverage)
    ) {
      return refuse(
        "HOSTILE_INPUT",
        "evaluateBlastRadiusPolicy.options.coverage",
        `expected a plain coverage object, got ${
          rawCoverage === null
            ? "null"
            : Array.isArray(rawCoverage)
              ? "an array"
              : typeof rawCoverage
        }`,
      );
    }
    const plain = readPlainObject(
      rawCoverage,
      MAX_COVERAGE_ENTRIES,
      "evaluateBlastRadiusPolicy.options.coverage",
      isProxy,
    );
    if (!plain.success) return plain;
    const coverageRecord = plain.value.record;
    for (const language of plain.value.keys) {
      // The language key is a bounded, non-empty string.
      const key = readBoundedString(
        language,
        "evaluateBlastRadiusPolicy.options.coverage",
        isProxy,
      );
      if (!key.success) return key;
      if (key.value.trim().length === 0) {
        return refuse(
          "MALFORMED_ONTOLOGY",
          "evaluateBlastRadiusPolicy.options.coverage",
          "coverage language key is empty or whitespace-only",
        );
      }
      // The status must be an exact coverage-status string. The refusal names
      // the field and the allowed statuses but NEVER echoes the supplied
      // value: it is untrusted input, and echoing it into an error message
      // would hand hostile data a channel into CLI output.
      const rawStatus: unknown = coverageRecord[language];
      if (typeof rawStatus !== "string" || !COVERAGE_STATUSES.has(rawStatus)) {
        return refuse(
          "MALFORMED_ONTOLOGY",
          "evaluateBlastRadiusPolicy.options.coverage",
          "coverage status must be one of covered, partial, none",
        );
      }
      if (rawStatus !== "covered") {
        unknownEdges.push({
          category: "unknown_edge",
          name: language,
          change_kind: rawStatus,
        });
      }
      const tick = checkBudget(
        clock.value,
        MAX_POLICY_BUDGET_MS,
        "evaluateBlastRadiusPolicy",
      );
      if (!tick.success) return tick;
    }
  }

  // --- classify -----------------------------------------------------------
  const blocks: BlastRadiusBlockEntry[] = [];
  const reported: BlastRadiusReportedEntry[] = [];

  /**
   * Budget check bound to the evaluation phase: called before and after
   * processing each input array and during every bounded iteration, so a
   * long-running loop cannot run past `MAX_POLICY_BUDGET_MS` unchecked.
   */
  const budget = (): Result<null> =>
    checkBudget(clock.value, MAX_POLICY_BUDGET_MS, "evaluateBlastRadiusPolicy");

  // Consequences map to their matching block kinds; ANY other non-empty
  // string kind maps to "unknown_consequence_kind" and blocks by default.
  const budgetOpenConsequences = budget();
  if (!budgetOpenConsequences.success) return budgetOpenConsequences;
  for (let i = 0; i < consequencesRaw.value.length; i++) {
    const block = readConsequenceBlock(
      consequencesRaw.value[i],
      `plan.consequences[${i}]`,
      isProxy,
    );
    if (!block.success) return block;
    blocks.push(block.value);
    const tick = budget();
    if (!tick.success) return tick;
  }
  // RLS policies: removed / modified weaken tenant RLS and block; added is
  // reported only.
  const budgetOpenRls = budget();
  if (!budgetOpenRls.success) return budgetOpenRls;
  for (let i = 0; i < rlsRaw.value.length; i++) {
    const entry = readRlsEntry(
      rlsRaw.value[i],
      `plan.rls_policies[${i}]`,
      isProxy,
    );
    if (!entry.success) return entry;
    if (entry.value.block) blocks.push(entry.value.block);
    if (entry.value.reported) reported.push(entry.value.reported);
    const tick = budget();
    if (!tick.success) return tick;
  }
  // Artefacts.
  const budgetOpenArtefacts = budget();
  if (!budgetOpenArtefacts.success) return budgetOpenArtefacts;
  for (let i = 0; i < artifactsRaw.value.length; i++) {
    const path = `plan.artefacts[${i}]`;
    const plain = readPlainObject(artifactsRaw.value[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const entryPath = readNonEmptyField(record, "path", path, isProxy);
    if (!entryPath.success) return entryPath;
    const kind = readEnumField(record, "kind", CHANGE_KINDS, path);
    if (!kind.success) return kind;
    const entry: BlastRadiusReportedEntry = {
      category: "artefact",
      name: entryPath.value,
      change_kind: kind.value,
    };
    reported.push(entry);
    const tick = budget();
    if (!tick.success) return tick;
  }
  // MCP tools.
  const budgetOpenMcp = budget();
  if (!budgetOpenMcp.success) return budgetOpenMcp;
  for (let i = 0; i < mcpRaw.value.length; i++) {
    const path = `plan.mcp_tools[${i}]`;
    const plain = readPlainObject(mcpRaw.value[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const name = readNonEmptyField(record, "name", path, isProxy);
    if (!name.success) return name;
    const toolKind = readEnumField(
      record,
      "tool_kind",
      new Set(["read", "kinetic"]),
      path,
    );
    if (!toolKind.success) return toolKind;
    const kind = readEnumField(record, "kind", CHANGE_KINDS, path);
    if (!kind.success) return kind;
    const entry: BlastRadiusReportedEntry = {
      category: "mcp_tool",
      name: name.value,
      change_kind: kind.value,
    };
    reported.push(entry);
    const tick = budget();
    if (!tick.success) return tick;
  }
  // Kinetic actions.
  const budgetOpenKinetic = budget();
  if (!budgetOpenKinetic.success) return budgetOpenKinetic;
  for (let i = 0; i < kineticRaw.value.length; i++) {
    const path = `plan.kinetic_actions[${i}]`;
    const plain = readPlainObject(kineticRaw.value[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const name = readNonEmptyField(record, "name", path, isProxy);
    if (!name.success) return name;
    const kind = readEnumField(record, "kind", CHANGE_KINDS, path);
    if (!kind.success) return kind;
    const entry: BlastRadiusReportedEntry = {
      category: "kinetic_action",
      name: name.value,
      change_kind: kind.value,
    };
    reported.push(entry);
    const tick = budget();
    if (!tick.success) return tick;
  }
  // Certified elements.
  const budgetOpenCertified = budget();
  if (!budgetOpenCertified.success) return budgetOpenCertified;
  for (let i = 0; i < certifiedRaw.value.length; i++) {
    const reportedEntry = readCertifiedReported(
      certifiedRaw.value[i],
      `plan.certified_elements[${i}]`,
      isProxy,
    );
    if (!reportedEntry.success) return reportedEntry;
    reported.push(reportedEntry.value);
    const tick = budget();
    if (!tick.success) return tick;
  }
  const budgetClassify = budget();
  if (!budgetClassify.success) return budgetClassify;

  // D15: unknown import edges are reported, never dropped, and always
  // require human sign-off. They are merged into `reported` so the verdict
  // stays "reported" when nothing blocks.
  reported.push(...unknownEdges);
  const requiresHumanSignOff = unknownEdges.length > 0;

  // --- match overrides ----------------------------------------------------
  const auditEntries: BlastRadiusAuditEntry[] = [];
  const lifted = new Set<number>();
  for (let b = 0; b < blocks.length; b++) {
    const block = blocks[b];
    for (let o = 0; o < approved.length; o++) {
      if (lifted.has(o)) continue;
      const override = approved[o];
      // An override lifts a block only when kind AND subject match and it has
      // not expired at the evaluation instant. Expired overrides never lift a
      // block and emit no audit entries.
      if (
        override.kind === block.kind &&
        override.subject === block.subject &&
        override.expires_at > clock.value.startMs
      ) {
        blocks[b] = { ...block, overridden: true };
        lifted.add(o);
        auditEntries.push({
          kind: override.kind,
          subject: override.subject,
          client_approver: override.client_approver,
          maintainer: override.maintainer,
          reason: override.reason,
          expires_at: override.expires_at,
          evaluated_at: clock.value.startMs,
        });
        break;
      }
    }
    const tick = checkBudget(
      clock.value,
      MAX_POLICY_BUDGET_MS,
      "evaluateBlastRadiusPolicy",
    );
    if (!tick.success) return tick;
  }
  const budgetMatch = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!budgetMatch.success) return budgetMatch;

  // --- verdict ------------------------------------------------------------
  const verdict: BlastRadiusVerdict = {
    schema_version: "1.0",
    verdict: blocks.some((block) => !block.overridden) ? "blocked" : "reported",
    blocks: [...blocks].sort(compareBlockEntries),
    reported: [...reported].sort(compareReportedEntries),
    audit_entries: [...auditEntries].sort(compareAuditEntries),
    ...(requiresHumanSignOff ? { requires_human_sign_off: true } : {}),
  };
  const finalBudget = checkBudget(
    clock.value,
    MAX_POLICY_BUDGET_MS,
    "evaluateBlastRadiusPolicy",
  );
  if (!finalBudget.success) return finalBudget;
  return ok(verdict);
}

// ---------------------------------------------------------------------------
// Deterministic ordering (code-point tuples)
// ---------------------------------------------------------------------------

/** Blocks sort by (kind, subject, detail, overridden) in code-point order. */
function compareBlockEntries(
  a: BlastRadiusBlockEntry,
  b: BlastRadiusBlockEntry,
): number {
  return (
    compareCodePoint(a.kind, b.kind) ||
    compareCodePoint(a.subject, b.subject) ||
    compareCodePoint(a.detail, b.detail) ||
    (booleanKey(a.overridden) < booleanKey(b.overridden)
      ? -1
      : booleanKey(a.overridden) > booleanKey(b.overridden)
        ? 1
        : 0)
  );
}

/** Reported entries sort by (category, name, change_kind) in code-point order. */
function compareReportedEntries(
  a: BlastRadiusReportedEntry,
  b: BlastRadiusReportedEntry,
): number {
  return (
    compareCodePoint(a.category, b.category) ||
    compareCodePoint(a.name, b.name) ||
    compareCodePoint(a.change_kind, b.change_kind)
  );
}

/**
 * Audit entries sort by (kind, subject, client_approver, maintainer, reason,
 * expires_at, evaluated_at) in code-point order; numeric fields compare via
 * their fixed `JSON.stringify` representation.
 */
function compareAuditEntries(
  a: BlastRadiusAuditEntry,
  b: BlastRadiusAuditEntry,
): number {
  return (
    compareCodePoint(a.kind, b.kind) ||
    compareCodePoint(a.subject, b.subject) ||
    compareCodePoint(a.client_approver, b.client_approver) ||
    compareCodePoint(a.maintainer, b.maintainer) ||
    compareCodePoint(a.reason, b.reason) ||
    compareNumeric(a.expires_at, b.expires_at) ||
    compareNumeric(a.evaluated_at, b.evaluated_at)
  );
}

function compareNumeric(a: number, b: number): number {
  const ka = numericKey(a);
  const kb = numericKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

// ---------------------------------------------------------------------------
// serializeBlastRadiusVerdict
// ---------------------------------------------------------------------------

/**
 * Serialise a blast-radius verdict into the deterministic, code-point-sorted
 * brief JSON. The injected `isProxy` detector is REQUIRED. The verdict is
 * validated (every required field, every nested entry shape and enum value)
 * and then rebuilt through own descriptors — the caller's raw object (and any
 * nested getter) is never serialised directly. The rebuilt copy is bounded by
 * `MAX_SERIALIZE_NODES`.
 */
export function serializeBlastRadiusVerdict(
  verdict: unknown,
  options: SerializeBlastRadiusVerdictOptions,
): Result<string> {
  const opts = validateOptions(
    options,
    "serializeBlastRadiusVerdict.options",
    true,
  );
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;

  if (
    verdict === null ||
    typeof verdict !== "object" ||
    Array.isArray(verdict)
  ) {
    return refuse(
      "HOSTILE_INPUT",
      "verdict",
      `expected a verdict object at verdict, got ${
        verdict === null
          ? "null"
          : Array.isArray(verdict)
            ? "an array"
            : typeof verdict
      }`,
    );
  }
  const gate = proxyGate(verdict, "verdict", isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(verdict, MAX_OBJECT_FIELDS, "verdict", isProxy);
  if (!plain.success) return plain;
  const record = plain.value.record;
  for (const key of VERDICT_REQUIRED_FIELDS) {
    const field = readOwnDataProperty(verdict, key, `verdict.${key}`, isProxy);
    if (!field.success) return field;
    if (field.value === undefined) {
      return refuse(
        "MALFORMED_ONTOLOGY",
        `verdict.${key}`,
        `missing required field "${key}" at verdict.${key}`,
      );
    }
  }
  if (record["schema_version"] !== "1.0") {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.schema_version",
      `schema_version at verdict.schema_version must be "1.0", got ${safeEcho(record["schema_version"])}`,
    );
  }
  if (record["verdict"] !== "blocked" && record["verdict"] !== "reported") {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.verdict",
      `verdict at verdict.verdict must be "blocked" or "reported", got ${safeEcho(record["verdict"])}`,
    );
  }
  const blocksRaw = readDenseArray(
    record["blocks"],
    MAX_SERIALIZE_NODES,
    "verdict.blocks",
    isProxy,
  );
  if (!blocksRaw.success) return blocksRaw;
  const reportedRaw = readDenseArray(
    record["reported"],
    MAX_SERIALIZE_NODES,
    "verdict.reported",
    isProxy,
  );
  if (!reportedRaw.success) return reportedRaw;
  const auditRaw = readDenseArray(
    record["audit_entries"],
    MAX_SERIALIZE_NODES,
    "verdict.audit_entries",
    isProxy,
  );
  if (!auditRaw.success) return auditRaw;

  const counter: NodeCounter = { count: 1 };
  const blocks = readBlockEntries(blocksRaw.value, isProxy, counter);
  if (!blocks.success) return blocks;
  const reported = readReportedEntries(reportedRaw.value, isProxy, counter);
  if (!reported.success) return reported;
  const audit = readAuditEntries(auditRaw.value, isProxy, counter);
  if (!audit.success) return audit;
  // Consistency: the verdict status must match the block state exactly —
  // "blocked" exactly when at least one block is unoverridden, "reported"
  // otherwise (including when there are no blocks at all).
  const hasUnoverridden = blocks.value.some((block) => !block.overridden);
  if (record["verdict"] === "reported" && hasUnoverridden) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.verdict",
      `a "reported" verdict must not carry an unoverridden block (inconsistent verdict at verdict.verdict)`,
    );
  }
  if (record["verdict"] === "blocked" && !hasUnoverridden) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.verdict",
      `a "blocked" verdict requires at least one unoverridden block (inconsistent verdict at verdict.verdict)`,
    );
  }

  // Every applied override must be logged: pair each overridden block with
  // one audit entry on the evaluator's match key (kind, subject).
  const auditBudget = new Map<string, number>();
  for (const entry of audit.value) {
    const key = JSON.stringify([entry.kind, entry.subject]);
    auditBudget.set(key, (auditBudget.get(key) ?? 0) + 1);
  }
  for (const block of blocks.value) {
    if (!block.overridden) continue;
    const key = JSON.stringify([block.kind, block.subject]);
    const left = auditBudget.get(key) ?? 0;
    if (left === 0) {
      return refuse(
        "MALFORMED_ONTOLOGY",
        "verdict.audit_entries",
        "every overridden block requires a matching audit entry (missing audit entry at verdict.audit_entries)",
      );
    }
    auditBudget.set(key, left - 1);
  }

  // D15: `requires_human_sign_off` is optional but constrained — when
  // present it must be exactly `true`, and it must be present (true) exactly
  // when `reported` carries at least one "unknown_edge" entry.
  const hasUnknownEdge = reported.value.some(
    (entry) => entry.category === "unknown_edge",
  );
  const signOff = readOwnDataProperty(
    verdict,
    "requires_human_sign_off",
    "verdict.requires_human_sign_off",
    isProxy,
  );
  if (!signOff.success) return signOff;
  if (signOff.value === undefined) {
    if (hasUnknownEdge) {
      return refuse(
        "MALFORMED_ONTOLOGY",
        "verdict.requires_human_sign_off",
        'a verdict with "unknown_edge" reported entries requires requires_human_sign_off: true (inconsistent verdict at verdict.requires_human_sign_off)',
      );
    }
  } else if (signOff.value !== true) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.requires_human_sign_off",
      `requires_human_sign_off at verdict.requires_human_sign_off must be true when present, got ${safeEcho(signOff.value)}`,
    );
  } else if (!hasUnknownEdge) {
    return refuse(
      "MALFORMED_ONTOLOGY",
      "verdict.requires_human_sign_off",
      'requires_human_sign_off: true requires at least one "unknown_edge" reported entry (inconsistent verdict at verdict.requires_human_sign_off)',
    );
  }

  // Byte-stability: the serializer must not preserve the caller's array
  // order — sort every validated array by its specified tuple comparator so
  // semantically identical verdicts serialise to identical JSON.
  const copy: BlastRadiusVerdict = {
    schema_version: "1.0",
    verdict: record["verdict"] as BlastRadiusVerdictStatus,
    blocks: [...blocks.value].sort(compareBlockEntries),
    reported: [...reported.value].sort(compareReportedEntries),
    audit_entries: [...audit.value].sort(compareAuditEntries),
    ...(signOff.value === true ? { requires_human_sign_off: true } : {}),
  };
  return ok(serializeBriefJson(copy));
}

function countNode(counter: NodeCounter, path: string): Result<null> {
  counter.count += 1;
  if (counter.count > MAX_SERIALIZE_NODES) {
    return refuse(
      "BOUNDS_EXCEEDED",
      path,
      `verdict exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
    );
  }
  return ok(null);
}

function readBlockEntries(
  items: readonly unknown[],
  isProxy: IsProxyDetector,
  counter: NodeCounter,
): Result<BlastRadiusBlockEntry[]> {
  const out: BlastRadiusBlockEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const path = `verdict.blocks[${i}]`;
    const counted = countNode(counter, path);
    if (!counted.success) return counted;
    const plain = readPlainObject(items[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const kind = readEnumField(record, "kind", BLOCK_KINDS, path);
    if (!kind.success) return kind;
    const subject = readNonEmptyField(record, "subject", path, isProxy);
    if (!subject.success) return subject;
    const detail = readNonEmptyField(record, "detail", path, isProxy);
    if (!detail.success) return detail;
    const overridden = record["overridden"];
    if (typeof overridden !== "boolean") {
      return refuse(
        "MALFORMED_ONTOLOGY",
        `${path}.overridden`,
        `expected a boolean at ${path}.overridden, got ${
          overridden === null ? "null" : typeof overridden
        }`,
      );
    }
    out.push({
      kind: kind.value as BlastRadiusBlockKind,
      subject: subject.value,
      detail: detail.value,
      overridden,
    });
  }
  return ok(out);
}

function readReportedEntries(
  items: readonly unknown[],
  isProxy: IsProxyDetector,
  counter: NodeCounter,
): Result<BlastRadiusReportedEntry[]> {
  const out: BlastRadiusReportedEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const path = `verdict.reported[${i}]`;
    const counted = countNode(counter, path);
    if (!counted.success) return counted;
    const plain = readPlainObject(items[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const category = readEnumField(
      record,
      "category",
      REPORTED_CATEGORIES,
      path,
    );
    if (!category.success) return category;
    const name = readNonEmptyField(record, "name", path, isProxy);
    if (!name.success) return name;
    // `change_kind` is enum-valued per category: certified elements report
    // the certification reason; unknown edges report their coverage status
    // ("partial" | "none", never "covered"); every other category reports a
    // change kind.
    const allowedKinds =
      category.value === "certified_element"
        ? CERTIFIED_REASON_KINDS
        : category.value === "unknown_edge"
          ? UNKNOWN_EDGE_KINDS
          : CHANGE_KINDS;
    const changeKind = readEnumField(record, "change_kind", allowedKinds, path);
    if (!changeKind.success) return changeKind;
    out.push({
      category: category.value as BlastRadiusReportedEntry["category"],
      name: name.value,
      change_kind: changeKind.value,
    });
  }
  return ok(out);
}

function readAuditEntries(
  items: readonly unknown[],
  isProxy: IsProxyDetector,
  counter: NodeCounter,
): Result<BlastRadiusAuditEntry[]> {
  const out: BlastRadiusAuditEntry[] = [];
  for (let i = 0; i < items.length; i++) {
    const path = `verdict.audit_entries[${i}]`;
    const counted = countNode(counter, path);
    if (!counted.success) return counted;
    const plain = readPlainObject(items[i], 8, path, isProxy);
    if (!plain.success) return plain;
    const record = plain.value.record;
    const kind = readEnumField(record, "kind", BLOCK_KINDS, path);
    if (!kind.success) return kind;
    const subject = readNonEmptyField(record, "subject", path, isProxy);
    if (!subject.success) return subject;
    const clientApprover = readNonEmptyField(
      record,
      "client_approver",
      path,
      isProxy,
    );
    if (!clientApprover.success) return clientApprover;
    const maintainer = readNonEmptyField(record, "maintainer", path, isProxy);
    if (!maintainer.success) return maintainer;
    const reason = readNonEmptyField(record, "reason", path, isProxy);
    if (!reason.success) return reason;
    const expiresAt = readFiniteNumberField(record, "expires_at", path);
    if (!expiresAt.success) return expiresAt;
    const evaluatedAt = readFiniteNumberField(record, "evaluated_at", path);
    if (!evaluatedAt.success) return evaluatedAt;
    out.push({
      kind: kind.value as BlastRadiusBlockKind,
      subject: subject.value,
      client_approver: clientApprover.value,
      maintainer: maintainer.value,
      reason: reason.value,
      expires_at: expiresAt.value,
      evaluated_at: evaluatedAt.value,
    });
  }
  return ok(out);
}
