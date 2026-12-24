// packages/ontology/src/core/OntologyChangePlan.ts
//
// Lane HXO17: pure, environment-agnostic change-plan and blast-radius
// reporter. Given two validated ontology documents (`before`, `after`),
// `planOntologyChange` produces a read-only report of every generated
// artefact, RLS policy, MCP tool, kinetic action, and certified element the
// change touches, plus the structural consequences it introduces. The plan
// runs BEFORE any migration and refuses nothing on valid changes — it only
// reports. ZERO `node:*` imports: portable to a browser, a worker, or a
// Node process (layer rule: core/ is pure).

import type {
  IsProxyDetector,
  OntologyDocument,
  OntologyEntity,
  OntologyKineticAction,
  OntologyLink,
  OntologyProperty,
  Result,
  Validated,
} from "./OntologyAst.js";
import { err, isValidated, ok, OntologyCodecError } from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_OBJECT_FIELDS,
  MAX_SERIALIZE_NODES,
  normalizeOntologyAst,
  proxyGate,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  validateOptions,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";
import {
  demoteChangedCertifiedElements,
  effectiveCertificationStatus,
} from "./OntologyCertification.js";
import { diffOntologyMigrations } from "./OntologyMigration.js";
import { createPostgresTargetEmitter } from "./PostgresTargetEmitter.js";
import {
  compileMcpReadTools,
  createMcpReadToolEmitter,
} from "./McpReadToolTarget.js";
import {
  compileMcpKineticTools,
  createMcpKineticToolEmitter,
} from "./McpKineticToolTarget.js";
import {
  DEFAULT_ROLE_CLAIM,
  DEFAULT_TENANT_CLAIM,
} from "./PostgresRlsPolicies.js";
import { listLinkTables, type LinkTable } from "./LinkTables.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Wall-clock budget for one `planOntologyChange` call. */
export const MAX_CHANGE_PLAN_BUDGET_MS = 2_000;

/** Direction of one blast-radius entry. */
export type OntologyChangeKind = "added" | "modified" | "removed";

/** Options for `planOntologyChange` — `isProxy` is REQUIRED. */
export interface OntologyChangePlanOptions {
  readonly isProxy: IsProxyDetector;
  readonly now?: () => number;
}

/** Options for `serializeOntologyChangePlan` — `isProxy` is REQUIRED. */
export interface SerializeOntologyChangePlanOptions {
  readonly isProxy: IsProxyDetector;
}

/** One generated artefact touched by the change. */
export interface ArtefactBlastEntry {
  readonly path: string;
  readonly kind: OntologyChangeKind;
}

/** One RLS policy touched by the change. */
export interface RlsPolicyBlastEntry {
  readonly policy_name: string;
  readonly table: string;
  readonly kind: OntologyChangeKind;
}

/** One MCP tool touched by the change. */
export interface McpToolBlastEntry {
  readonly name: string;
  readonly tool_kind: "read" | "kinetic";
  readonly kind: OntologyChangeKind;
}

/** One kinetic action touched by the change. */
export interface KineticActionBlastEntry {
  readonly name: string;
  readonly kind: OntologyChangeKind;
}

/** One certified element demoted or removed by the change. */
export interface CertifiedElementBlastEntry {
  readonly element_kind: "entity" | "property" | "link" | "kinetic_action";
  readonly name: string;
  readonly status_before: "certified";
  readonly reason: "changed" | "removed";
}

/** Structural consequence introduced by the change. */
export type ChangeConsequenceKind =
  | "widened_access_group"
  | "new_destructive_migration"
  | "approval_gate_removed";

export interface ChangeConsequence {
  readonly kind: ChangeConsequenceKind;
  readonly subject: string;
  readonly detail: string;
}

/** The full read-only change-plan report. */
export interface OntologyChangePlanReport {
  readonly schema_version: "1.0";
  readonly status: "unchanged" | "changed";
  readonly artefacts: readonly ArtefactBlastEntry[];
  readonly rls_policies: readonly RlsPolicyBlastEntry[];
  readonly mcp_tools: readonly McpToolBlastEntry[];
  readonly kinetic_actions: readonly KineticActionBlastEntry[];
  readonly certified_elements: readonly CertifiedElementBlastEntry[];
  readonly consequences: readonly ChangeConsequence[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** snake_case for SQL identifiers (mirrors PostgresRlsPolicies). */
function snakeCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

const TENANT_POLICY_SUFFIX = "_tenant_isolation";
const ROLE_POLICY_SUFFIX = "_role_read";

/** Validate a `Validated` wrapper and normalise the wrapped document. */
function validateAndNormalize(
  input: unknown,
  path: string,
  isProxy: IsProxyDetector,
): Result<Validated<OntologyDocument>> {
  if (!isValidated(input)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a validated ontology document at ${path}`,
      ),
    );
  }
  const gate = proxyGate(input, path, isProxy);
  if (gate) return err(gate);
  try {
    return ok(normalizeOntologyAst(input as Validated<OntologyDocument>));
  } catch (caught: unknown) {
    if (caught instanceof OntologyCodecError) return err(caught);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `ontology normalisation refused the document at ${path}`,
      ),
    );
  }
}

/** Readable roles for one sensitivity group, code-point sorted. */
function readableRoles(doc: OntologyDocument, group: string): string[] {
  return Object.keys(doc.access.roles)
    .filter((role) =>
      (doc.access.roles[role] as readonly string[]).includes(group),
    )
    .sort(compareCodePoint);
}

/** Effective JWT claim names for one document. */
function effectiveClaims(doc: OntologyDocument): {
  tenant: string;
  role: string;
} {
  const mapping = doc.access.claim_mapping;
  return {
    tenant: mapping?.tenant_claim ?? DEFAULT_TENANT_CLAIM,
    role: mapping?.role_claim ?? DEFAULT_ROLE_CLAIM,
  };
}

/** Deterministic signature of the generated tenant-isolation policy. */
function tenantPolicySignature(doc: OntologyDocument): string {
  return effectiveClaims(doc).tenant;
}

/** Deterministic signature of the generated role-read policy. */
function rolePolicySignature(
  doc: OntologyDocument,
  entity: OntologyEntity,
): string {
  return [
    effectiveClaims(doc).role,
    readableRoles(doc, entity.sensitivity_group).join(","),
  ].join("|");
}

/** Diff a keyed map of serialised values into blast entries. */
function diffByKey(
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
): { added: string[]; removed: string[]; modified: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  for (const [key, beforeValue] of before) {
    const afterValue = after.get(key);
    if (afterValue === undefined) {
      removed.push(key);
    } else if (
      serializeBriefJson(beforeValue) !== serializeBriefJson(afterValue)
    ) {
      modified.push(key);
    }
  }
  for (const key of after.keys()) {
    if (!before.has(key)) added.push(key);
  }
  return { added, removed, modified };
}

// ---------------------------------------------------------------------------
// planOntologyChange
// ---------------------------------------------------------------------------

/**
 * Diff two validated ontology documents and report the blast radius of the
 * change across every generated artefact, RLS policy, MCP tool, kinetic
 * action, and certified element, plus the structural consequences the change
 * introduces. Pure and environment-agnostic: the Proxy detector and clock are
 * injected, and every failure is a typed `Result` refusal — never a throw.
 * The plan runs BEFORE any migration and refuses nothing on valid changes.
 */
export function planOntologyChange(
  before: Validated<OntologyDocument>,
  after: Validated<OntologyDocument>,
  options: OntologyChangePlanOptions,
): Result<OntologyChangePlanReport> {
  const opts = validateOptions(options, "planOntologyChange.options", true);
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;
  const nowFn = opts.value.now ?? Date.now;
  const clockResult = buildClock(nowFn);
  if (!clockResult.success) return clockResult;
  const clock: DecodeClock = clockResult.value;

  // Phase 1: validate and normalise both documents.
  let budget = checkBudget(
    clock,
    MAX_CHANGE_PLAN_BUDGET_MS,
    "planOntologyChange",
  );
  if (!budget.success) return budget;
  const beforeNormResult = validateAndNormalize(before, "before", isProxy);
  if (!beforeNormResult.success) return beforeNormResult;
  const afterNormResult = validateAndNormalize(after, "after", isProxy);
  if (!afterNormResult.success) return afterNormResult;
  const beforeNorm = beforeNormResult.value;
  const afterNorm = afterNormResult.value;
  const beforeDoc: OntologyDocument = beforeNorm.value;
  const afterDoc: OntologyDocument = afterNorm.value;

  // Phase 2: generated artefacts (Postgres + MCP read + MCP kinetic).
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const beforeFiles = new Map<string, string>();
  const afterFiles = new Map<string, string>();
  const postgresEmitter = createPostgresTargetEmitter({ isProxy });
  const readEmitter = createMcpReadToolEmitter({ isProxy });
  const kineticEmitter = createMcpKineticToolEmitter({ isProxy });
  const collect = (
    doc: Validated<OntologyDocument>,
    into: Map<string, string>,
  ): Result<null> => {
    const postgres = postgresEmitter.emit(doc);
    if (!postgres.success) return postgres;
    const read = readEmitter.emit(doc);
    if (!read.success) return read;
    const kinetic = kineticEmitter.emit(doc);
    if (!kinetic.success) return kinetic;
    for (const file of [...postgres.value, ...read.value, ...kinetic.value]) {
      into.set(file.path, file.content);
    }
    return ok(null);
  };
  const beforeCollect = collect(beforeNorm, beforeFiles);
  if (!beforeCollect.success) return beforeCollect;
  const afterCollect = collect(afterNorm, afterFiles);
  if (!afterCollect.success) return afterCollect;

  // Phase 3: migration diff (reuses HXO9 `diffOntologyMigrations` directly).
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const migrationPlan = diffOntologyMigrations(beforeNorm, afterNorm, {
    isProxy,
    allowDestructive: destructiveAllowances(beforeDoc, afterDoc),
  });
  if (!migrationPlan.success) return migrationPlan;
  const migrationChanges = migrationPlan.value.changes;
  if (migrationChanges.length > 0) {
    afterFiles.set("migrations/0001_ontology_diff.sql", "");
  }

  const artefacts: ArtefactBlastEntry[] = [];
  for (const entry of diffFileMaps(beforeFiles, afterFiles)) {
    artefacts.push({ path: entry.path, kind: entry.kind });
  }
  artefacts.sort((a, b) => compareCodePoint(a.path, b.path));

  // Phase 4: RLS policy blast radius.
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const rls_policies = diffRlsPolicies(beforeDoc, afterDoc);

  // Phase 5: MCP tool blast radius.
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const mcp_tools = diffMcpTools(beforeNorm, afterNorm, isProxy);
  if (!mcp_tools.success) return mcp_tools;

  // Phase 6: kinetic action blast radius.
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const kinetic_actions: KineticActionBlastEntry[] = [];
  const beforeActions = new Map<string, OntologyKineticAction>();
  for (const action of beforeDoc.kinetic_actions) {
    beforeActions.set(action.name, action);
  }
  const afterActions = new Map<string, OntologyKineticAction>();
  for (const action of afterDoc.kinetic_actions) {
    afterActions.set(action.name, action);
  }
  const actionDiff = diffByKey(
    new Map([...beforeActions].map(([k, v]) => [k, v as unknown])),
    new Map([...afterActions].map(([k, v]) => [k, v as unknown])),
  );
  for (const name of actionDiff.added) {
    kinetic_actions.push({ name, kind: "added" });
  }
  for (const name of actionDiff.removed) {
    kinetic_actions.push({ name, kind: "removed" });
  }
  for (const name of actionDiff.modified) {
    kinetic_actions.push({ name, kind: "modified" });
  }
  kinetic_actions.sort((a, b) => compareCodePoint(a.name, b.name));

  // Phase 7: certified-element blast radius (reuses HXO11 demotion).
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const demoted = demoteChangedCertifiedElements(beforeNorm, afterNorm);
  if (!demoted.success) return demoted;
  const certified_elements = diffCertifiedElements(
    beforeDoc,
    afterDoc,
    demoted.value.value,
  );

  // Phase 8: consequences.
  budget = checkBudget(clock, MAX_CHANGE_PLAN_BUDGET_MS, "planOntologyChange");
  if (!budget.success) return budget;
  const consequences: ChangeConsequence[] = [
    ...widenedAccessGroupConsequences(beforeDoc, afterDoc),
    ...destructiveMigrationConsequences(migrationChanges),
    ...approvalGateRemovedConsequences(beforeActions, afterActions),
  ];
  consequences.sort(
    (a, b) =>
      compareCodePoint(a.kind, b.kind) ||
      compareCodePoint(a.subject, b.subject) ||
      compareCodePoint(a.detail, b.detail),
  );

  const changed =
    artefacts.length > 0 ||
    rls_policies.length > 0 ||
    mcp_tools.value.length > 0 ||
    kinetic_actions.length > 0 ||
    certified_elements.length > 0 ||
    consequences.length > 0;

  return ok({
    schema_version: "1.0",
    status: changed ? "changed" : "unchanged",
    artefacts,
    rls_policies,
    mcp_tools: mcp_tools.value,
    kinetic_actions,
    certified_elements,
    consequences,
  });
}

/** Compute the destructive allowances implied by removals between the docs. */
export function destructiveAllowances(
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

/** Diff two emitted-file maps into (path, kind) pairs. */
function diffFileMaps(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): { path: string; kind: OntologyChangeKind }[] {
  const out: { path: string; kind: OntologyChangeKind }[] = [];
  for (const [path, beforeContent] of before) {
    const afterContent = after.get(path);
    if (afterContent === undefined) {
      out.push({ path, kind: "removed" });
    } else if (beforeContent !== afterContent) {
      out.push({ path, kind: "modified" });
    }
  }
  for (const path of after.keys()) {
    if (!before.has(path)) out.push({ path, kind: "added" });
  }
  return out;
}

/** Diff RLS policies per link table between the two documents. */
function diffLinkRlsPolicies(
  beforeDoc: OntologyDocument,
  afterDoc: OntologyDocument,
): RlsPolicyBlastEntry[] {
  const roleSignature = (doc: OntologyDocument, link: LinkTable): string => {
    const [from, to] = [link.fromTableId, link.toTableId].map((tableId) => {
      const entity = doc.entities.find((e) => snakeCase(e.name) === tableId);
      return entity === undefined
        ? []
        : readableRoles(doc, entity.sensitivity_group);
    });
    return [
      effectiveClaims(doc).role,
      from.filter((role) => to.includes(role)).join(","),
    ].join("|");
  };
  const both = (link: LinkTable, kind: OntologyChangeKind) =>
    [TENANT_POLICY_SUFFIX, ROLE_POLICY_SUFFIX].map((suffix) => ({
      policy_name: `${link.tableId}${suffix}`,
      table: link.tableId,
      kind,
    }));
  // Keyed by link name, as the migration is: a link that is dropped and added
  // under another name gets a new table, even when the table name is reused.
  const beforeLinks = new Map(
    listLinkTables(beforeDoc.links).map((l) => [l.linkName, l]),
  );
  const afterLinks = new Map(
    listLinkTables(afterDoc.links).map((l) => [l.linkName, l]),
  );
  const entries: RlsPolicyBlastEntry[] = [];
  for (const [name, before] of beforeLinks) {
    const after = afterLinks.get(name);
    if (after === undefined) {
      entries.push(...both(before, "removed"));
      continue;
    }
    if (tenantPolicySignature(beforeDoc) !== tenantPolicySignature(afterDoc)) {
      entries.push({
        policy_name: `${after.tableId}${TENANT_POLICY_SUFFIX}`,
        table: after.tableId,
        kind: "modified",
      });
    }
    if (roleSignature(beforeDoc, before) !== roleSignature(afterDoc, after)) {
      entries.push({
        policy_name: `${after.tableId}${ROLE_POLICY_SUFFIX}`,
        table: after.tableId,
        kind: "modified",
      });
    }
  }
  for (const [name, after] of afterLinks) {
    if (!beforeLinks.has(name)) entries.push(...both(after, "added"));
  }
  return entries;
}

/** Diff RLS policies per generated table between the two documents. */
function diffRlsPolicies(
  beforeDoc: OntologyDocument,
  afterDoc: OntologyDocument,
): RlsPolicyBlastEntry[] {
  const entries: RlsPolicyBlastEntry[] = [];
  const beforeEntities = new Map(beforeDoc.entities.map((e) => [e.name, e]));
  const afterEntities = new Map(afterDoc.entities.map((e) => [e.name, e]));
  const tables = new Set<string>([
    ...beforeEntities.keys(),
    ...afterEntities.keys(),
  ]);
  for (const name of [...tables].sort(compareCodePoint)) {
    const table = snakeCase(name);
    const beforeEntity = beforeEntities.get(name);
    const afterEntity = afterEntities.get(name);
    const tenantName = `${table}${TENANT_POLICY_SUFFIX}`;
    const roleName = `${table}${ROLE_POLICY_SUFFIX}`;
    if (beforeEntity === undefined) {
      entries.push(
        { policy_name: tenantName, table, kind: "added" },
        { policy_name: roleName, table, kind: "added" },
      );
      continue;
    }
    if (afterEntity === undefined) {
      entries.push(
        { policy_name: tenantName, table, kind: "removed" },
        { policy_name: roleName, table, kind: "removed" },
      );
      continue;
    }
    if (tenantPolicySignature(beforeDoc) !== tenantPolicySignature(afterDoc)) {
      entries.push({ policy_name: tenantName, table, kind: "modified" });
    }
    if (
      rolePolicySignature(beforeDoc, beforeEntity) !==
      rolePolicySignature(afterDoc, afterEntity)
    ) {
      entries.push({ policy_name: roleName, table, kind: "modified" });
    }
  }
  entries.push(...diffLinkRlsPolicies(beforeDoc, afterDoc));
  entries.sort((a, b) => compareCodePoint(a.policy_name, b.policy_name));
  return entries;
}

/** Diff MCP read and kinetic tool descriptors between the two documents. */
function diffMcpTools(
  beforeNorm: Validated<OntologyDocument>,
  afterNorm: Validated<OntologyDocument>,
  isProxy: IsProxyDetector,
): Result<McpToolBlastEntry[]> {
  const beforeRead = compileMcpReadTools(beforeNorm, { isProxy });
  if (!beforeRead.success) return beforeRead;
  const afterRead = compileMcpReadTools(afterNorm, { isProxy });
  if (!afterRead.success) return afterRead;
  const beforeKinetic = compileMcpKineticTools(beforeNorm, { isProxy });
  if (!beforeKinetic.success) return beforeKinetic;
  const afterKinetic = compileMcpKineticTools(afterNorm, { isProxy });
  if (!afterKinetic.success) return afterKinetic;

  const entries: McpToolBlastEntry[] = [];
  const readDiff = diffByKey(
    new Map(beforeRead.value.map((d) => [d.name, d as unknown])),
    new Map(afterRead.value.map((d) => [d.name, d as unknown])),
  );
  for (const name of readDiff.added) {
    entries.push({ name, tool_kind: "read", kind: "added" });
  }
  for (const name of readDiff.removed) {
    entries.push({ name, tool_kind: "read", kind: "removed" });
  }
  for (const name of readDiff.modified) {
    entries.push({ name, tool_kind: "read", kind: "modified" });
  }
  const kineticDiff = diffByKey(
    new Map(beforeKinetic.value.map((d) => [d.name, d as unknown])),
    new Map(afterKinetic.value.map((d) => [d.name, d as unknown])),
  );
  for (const name of kineticDiff.added) {
    entries.push({ name, tool_kind: "kinetic", kind: "added" });
  }
  for (const name of kineticDiff.removed) {
    entries.push({ name, tool_kind: "kinetic", kind: "removed" });
  }
  for (const name of kineticDiff.modified) {
    entries.push({ name, tool_kind: "kinetic", kind: "modified" });
  }
  entries.sort(
    (a, b) =>
      compareCodePoint(a.name, b.name) ||
      compareCodePoint(a.tool_kind, b.tool_kind),
  );
  return ok(entries);
}

/** Diff certified elements (entity / property / link / kinetic action). */
function diffCertifiedElements(
  beforeDoc: OntologyDocument,
  afterDoc: OntologyDocument,
  demotedDoc: OntologyDocument,
): CertifiedElementBlastEntry[] {
  const entries: CertifiedElementBlastEntry[] = [];

  const afterEntities = new Map(afterDoc.entities.map((e) => [e.name, e]));
  const demotedEntities = new Map(demotedDoc.entities.map((e) => [e.name, e]));
  for (const entity of beforeDoc.entities) {
    const entityCertified =
      effectiveCertificationStatus(entity.certification_status) === "certified";
    const afterEntity = afterEntities.get(entity.name);
    if (afterEntity === undefined) {
      if (entityCertified) {
        entries.push({
          element_kind: "entity",
          name: entity.name,
          status_before: "certified",
          reason: "removed",
        });
      }
    } else if (
      entityCertified &&
      (effectiveCertificationStatus(afterEntity.certification_status) ===
        "draft" ||
        effectiveCertificationStatus(
          demotedEntities.get(entity.name)?.certification_status,
        ) === "draft")
    ) {
      entries.push({
        element_kind: "entity",
        name: entity.name,
        status_before: "certified",
        reason: "changed",
      });
    }
    // Certified properties are diffed independently of the parent entity's
    // certification status — including when the parent entity was removed.
    const afterProps = (afterEntity?.properties ?? {}) as Readonly<
      Record<string, OntologyProperty>
    >;
    const demotedProps = (demotedEntities.get(entity.name)?.properties ??
      {}) as Readonly<Record<string, OntologyProperty>>;
    for (const [propKey, prop] of Object.entries(entity.properties)) {
      if (
        effectiveCertificationStatus(prop.certification_status) !== "certified"
      ) {
        continue;
      }
      const afterProp = Object.hasOwn(afterProps, propKey)
        ? afterProps[propKey]
        : undefined;
      if (afterProp === undefined) {
        entries.push({
          element_kind: "property",
          name: `${entity.name}.${propKey}`,
          status_before: "certified",
          reason: "removed",
        });
        continue;
      }
      if (
        effectiveCertificationStatus(afterProp.certification_status) ===
          "draft" ||
        effectiveCertificationStatus(
          demotedProps[propKey]?.certification_status,
        ) === "draft"
      ) {
        entries.push({
          element_kind: "property",
          name: `${entity.name}.${propKey}`,
          status_before: "certified",
          reason: "changed",
        });
      }
    }
  }

  const diffKind = (
    kind: CertifiedElementBlastEntry["element_kind"],
    beforeItems: readonly {
      name: string;
      certification_status?: "draft" | "certified";
    }[],
    afterItems: readonly {
      name: string;
      certification_status?: "draft" | "certified";
    }[],
    demotedItems: readonly {
      name: string;
      certification_status?: "draft" | "certified";
    }[],
  ): void => {
    const afterMap = new Map(afterItems.map((item) => [item.name, item]));
    const demotedMap = new Map(demotedItems.map((item) => [item.name, item]));
    for (const item of beforeItems) {
      if (
        effectiveCertificationStatus(item.certification_status) !== "certified"
      ) {
        continue;
      }
      const afterItem = afterMap.get(item.name);
      if (afterItem === undefined) {
        entries.push({
          element_kind: kind,
          name: item.name,
          status_before: "certified",
          reason: "removed",
        });
        continue;
      }
      if (
        effectiveCertificationStatus(afterItem.certification_status) ===
          "draft" ||
        effectiveCertificationStatus(
          demotedMap.get(item.name)?.certification_status,
        ) === "draft"
      ) {
        entries.push({
          element_kind: kind,
          name: item.name,
          status_before: "certified",
          reason: "changed",
        });
      }
    }
  };

  diffKind("link", beforeDoc.links, afterDoc.links, demotedDoc.links);
  diffKind(
    "kinetic_action",
    beforeDoc.kinetic_actions,
    afterDoc.kinetic_actions,
    demotedDoc.kinetic_actions,
  );

  entries.sort(
    (a, b) =>
      compareCodePoint(a.name, b.name) ||
      compareCodePoint(a.element_kind, b.element_kind),
  );
  return entries;
}

/** `widened_access_group` consequences across roles, entities, and actions. */
function widenedAccessGroupConsequences(
  beforeDoc: OntologyDocument,
  afterDoc: OntologyDocument,
): ChangeConsequence[] {
  const consequences: ChangeConsequence[] = [];

  const beforeRoles = beforeDoc.access.roles;
  const afterRoles = afterDoc.access.roles;
  for (const role of Object.keys(afterRoles).sort(compareCodePoint)) {
    const beforeGroups = Object.hasOwn(beforeRoles, role)
      ? (beforeRoles[role] as readonly string[])
      : undefined;
    const afterGroups = afterRoles[role] as readonly string[];
    if (beforeGroups === undefined) {
      if (afterGroups.length > 0) {
        consequences.push({
          kind: "widened_access_group",
          subject: role,
          detail: `new role grants sensitivity groups: ${[...afterGroups].sort(compareCodePoint).join(", ")}`,
        });
      }
      continue;
    }
    const gained = [...afterGroups]
      .filter((group) => !beforeGroups.includes(group))
      .sort(compareCodePoint);
    if (gained.length > 0) {
      consequences.push({
        kind: "widened_access_group",
        subject: role,
        detail: `role gains sensitivity groups: ${gained.join(", ")}`,
      });
    }
  }

  const beforeEntityMap = new Map(beforeDoc.entities.map((e) => [e.name, e]));
  for (const afterEntity of afterDoc.entities) {
    const beforeEntity = beforeEntityMap.get(afterEntity.name);
    if (beforeEntity === undefined) continue;
    if (beforeEntity.sensitivity_group === afterEntity.sensitivity_group)
      continue;
    const gained = readableRoles(
      afterDoc,
      afterEntity.sensitivity_group,
    ).filter(
      (role) =>
        !readableRoles(beforeDoc, beforeEntity.sensitivity_group).includes(
          role,
        ),
    );
    if (gained.length > 0) {
      consequences.push({
        kind: "widened_access_group",
        subject: afterEntity.name,
        detail: `sensitivity_group change grants additional readable roles: ${gained.join(", ")}`,
      });
    }
  }

  const beforeActionMap = new Map(
    beforeDoc.kinetic_actions.map((a) => [a.name, a]),
  );
  for (const afterAction of afterDoc.kinetic_actions) {
    const beforeAction = beforeActionMap.get(afterAction.name);
    if (beforeAction === undefined) continue;
    const gained = [...afterAction.allowed_roles]
      .filter((role) => !beforeAction.allowed_roles.includes(role))
      .sort(compareCodePoint);
    if (gained.length > 0) {
      consequences.push({
        kind: "widened_access_group",
        subject: afterAction.name,
        detail: `allowed_roles gains: ${gained.join(", ")}`,
      });
    }
  }

  return consequences;
}

/** `new_destructive_migration` consequences from the HXO9 migration diff. */
function destructiveMigrationConsequences(
  changes: readonly {
    kind: string;
    entity: string;
    field?: string;
    destructive: boolean;
  }[],
): ChangeConsequence[] {
  const consequences: ChangeConsequence[] = [];
  for (const change of changes) {
    if (change.destructive !== true) continue;
    const subject =
      change.field === undefined
        ? `${change.kind}:${change.entity}`
        : `${change.kind}:${change.entity}.${change.field}`;
    consequences.push({
      kind: "new_destructive_migration",
      subject,
      detail: `destructive migration change on table ${snakeCase(change.entity)}`,
    });
  }
  return consequences;
}

/** `approval_gate_removed` consequences between the two documents. */
function approvalGateRemovedConsequences(
  beforeActions: ReadonlyMap<string, OntologyKineticAction>,
  afterActions: ReadonlyMap<string, OntologyKineticAction>,
): ChangeConsequence[] {
  const consequences: ChangeConsequence[] = [];
  for (const [name, beforeAction] of beforeActions) {
    const afterAction = afterActions.get(name);
    if (afterAction === undefined) continue;
    if (beforeAction.requires_approval === false) continue;
    if (afterAction.requires_approval === false) {
      consequences.push({
        kind: "approval_gate_removed",
        subject: name,
        detail: "kinetic action no longer requires human approval",
      });
    }
  }
  return consequences;
}

// ---------------------------------------------------------------------------
// serializeOntologyChangePlan
// ---------------------------------------------------------------------------

const CHANGE_PLAN_REQUIRED_FIELDS: readonly string[] = [
  "schema_version",
  "status",
  "artefacts",
  "rls_policies",
  "mcp_tools",
  "kinetic_actions",
  "certified_elements",
  "consequences",
];

interface CopyBudget {
  nodes: number;
}

/**
 * Deep-copy a validated plan through own descriptors only (getters are NEVER
 * invoked), bounded by `MAX_SERIALIZE_NODES`. Throwing reflection, accessors,
 * prototypes, polluting keys, and non-finite numeric leaves are refused.
 */
function deepCopyPlanValue(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector,
  budget: CopyBudget,
): Result<unknown> {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol") {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing non-serialisable value at ${path}`,
        ),
      );
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          path,
          `refusing non-finite numeric leaf at ${path}`,
        ),
      );
    }
    return ok(value);
  }
  budget.nodes += 1;
  if (budget.nodes > MAX_SERIALIZE_NODES) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        path,
        `plan exceeds MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES}) at ${path}`,
      ),
    );
  }
  const gate = proxyGate(value, path, isProxy);
  if (gate) return err(gate);
  if (Array.isArray(value)) {
    if (value.length > MAX_SERIALIZE_NODES) {
      return err(
        new OntologyCodecError(
          "BOUNDS_EXCEEDED",
          path,
          `array at ${path} has ${value.length} items, exceeding MAX_SERIALIZE_NODES (${MAX_SERIALIZE_NODES})`,
        ),
      );
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      // Read each element through its own descriptor: a sparse index is a
      // MALFORMED_ONTOLOGY refusal and an accessor is a HOSTILE_INPUT
      // refusal — the getter is NEVER invoked.
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, String(i));
      } catch {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            `reflection threw while reading index ${i} of ${path}`,
          ),
        );
      }
      if (!desc) {
        return err(
          new OntologyCodecError(
            "MALFORMED_ONTOLOGY",
            path,
            `array at ${path} is sparse (missing index ${i})`,
          ),
        );
      }
      if ("get" in desc || "set" in desc) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            path,
            `element at ${path}[${i}] is an accessor (getters are never invoked)`,
          ),
        );
      }
      const element = ok(desc.value);
      if (!element.success) return element;
      const copied = deepCopyPlanValue(
        element.value,
        `${path}[${i}]`,
        isProxy,
        budget,
      );
      if (!copied.success) return copied;
      out.push(copied.value);
    }
    return ok(out);
  }
  const plain = readPlainObject(value, MAX_OBJECT_FIELDS, path, isProxy);
  if (!plain.success) return plain;
  const out: Record<string, unknown> = {};
  for (const key of plain.value.keys) {
    const field = readOwnDataProperty(
      value,
      key,
      `${path}.${safeEcho(key)}`,
      isProxy,
    );
    if (!field.success) return field;
    const copied = deepCopyPlanValue(
      field.value,
      `${path}.${safeEcho(key)}`,
      isProxy,
      budget,
    );
    if (!copied.success) return copied;
    out[key] = copied.value;
  }
  return ok(out);
}

/**
 * Serialise a change-plan report into the deterministic, code-point-sorted
 * brief JSON. The injected `isProxy` detector is REQUIRED. The plan is
 * validated (non-null plain object, gated by `isProxy`, every required field
 * present through an own descriptor) and then deep-copied through own
 * descriptors — the caller's raw object (and any nested getter) is never
 * serialised directly.
 */
export function serializeOntologyChangePlan(
  plan: OntologyChangePlanReport,
  options: SerializeOntologyChangePlanOptions,
): Result<string> {
  const opts = validateOptions(
    options,
    "serializeOntologyChangePlan.options",
    true,
  );
  if (!opts.success) return opts;
  const isProxy = opts.value.isProxy as IsProxyDetector;

  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "plan",
        `expected a plan object at plan, got ${
          plan === null
            ? "null"
            : Array.isArray(plan)
              ? "an array"
              : typeof plan
        }`,
      ),
    );
  }
  const gate = proxyGate(plan, "plan", isProxy);
  if (gate) return err(gate);
  const plain = readPlainObject(plan, 16, "plan", isProxy);
  if (!plain.success) return plain;
  for (const key of CHANGE_PLAN_REQUIRED_FIELDS) {
    const field = readOwnDataProperty(plan, key, `plan.${key}`, isProxy);
    if (!field.success) return field;
    if (field.value === undefined) {
      return err(
        new OntologyCodecError(
          "MALFORMED_ONTOLOGY",
          `plan.${key}`,
          `missing required field "${key}" at plan.${key}`,
        ),
      );
    }
  }
  const copy = deepCopyPlanValue(plan, "plan", isProxy, { nodes: 0 });
  if (!copy.success) return copy;
  return ok(serializeBriefJson(copy.value));
}
