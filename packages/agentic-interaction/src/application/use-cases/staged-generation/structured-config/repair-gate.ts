import type { ValidationReport } from "../../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../../domain/index";

/**
 * Summary of the optional Stage-7 verify-and-repair pass. Present on the result
 * only when a reviewer port was configured AND Stage 6 found errors (i.e. a
 * repair was attempted). `applied` is true only when the repaired manifest
 * strictly reduced the error count and replaced the original.
 */
export interface ManifestRepairSummary {
  attempted: boolean;
  applied: boolean;
  errorsBefore: number;
  errorsAfter: number;
  warningsBefore: number;
  warningsAfter: number;
}

export interface EntityCounts {
  contextCount: number;
  portCount: number;
  adapterCount: number;
  domainEntityCount: number;
  /** Sorted, normalized bounded-context names — lets the gate reject a
   * count-preserving SWAP (delete A, add C) that count equality alone misses. */
  contextNames: string[];
}

/**
 * Count domain members (aggregate roots / child entities + value objects) across
 * an assembled manifest's `layers.domain`. The gate uses this so a repair that
 * drops a context's domain model — e.g. a rename whose new context ships an EMPTY
 * `layers.domain` because the reviewer didn't carry the members over — is caught
 * even though contexts/ports/adapters are preserved (PR #344 review). Never throws.
 */
export function countDomainMembers(parsed: unknown): number {
  const root = (parsed ?? {}) as { bounded_contexts?: unknown };
  const contexts = Array.isArray(root.bounded_contexts)
    ? root.bounded_contexts
    : [];
  let count = 0;
  for (const ctx of contexts) {
    if (ctx == null || typeof ctx !== "object") continue;
    const domain = (
      ctx as {
        layers?: { domain?: { entities?: unknown; value_objects?: unknown } };
      }
    ).layers?.domain;
    if (Array.isArray(domain?.entities)) count += domain.entities.length;
    if (Array.isArray(domain?.value_objects))
      count += domain.value_objects.length;
  }
  return count;
}

/**
 * Sorted, normalized bounded-context names from an assembled manifest. The gate
 * compares the before/after set so a count-preserving SWAP (delete one context,
 * add another) is rejected — `contextCount` equality alone can't see it. Never throws.
 */
export function manifestContextNames(parsed: unknown): string[] {
  const root = (parsed ?? {}) as { bounded_contexts?: unknown };
  const contexts = Array.isArray(root.bounded_contexts)
    ? root.bounded_contexts
    : [];
  const names: string[] = [];
  for (const ctx of contexts) {
    if (ctx == null || typeof ctx !== "object") continue;
    const name = (ctx as { name?: unknown }).name;
    if (typeof name === "string") names.push(normalizeContextName(name));
  }
  return names.sort();
}

/**
 * Stage-7 integrity gate (pure). A repaired manifest is accepted only when it
 * strictly reduces the (R16/R17-excluded) error count AND does not shrink the
 * structure or drift the context set:
 *   - context count must be EXACT — no inventing or deleting bounded contexts;
 *   - the context-name SET must be identical UNLESS the baseline carried a
 *     renamable (R01) finding — count equality alone admits a SWAP (delete A,
 *     add C), so when no rename is warranted the names must match exactly; an
 *     R01 baseline opts into renames (the only repair that changes a name);
 *   - port/adapter counts may GROW (legitimate R03/R05 additive fixes) but never
 *     shrink (blocks "delete the offending port to shed its finding");
 *   - domain-member count must not shrink — a swap or a rename that drops the
 *     renamed context's domain keeps contexts/ports exact but loses members.
 * Counts are taken against the ORIGINAL Stage-6 manifest, never a reconstruction.
 * See docs/planning/stage7-repair-rca-and-remediation.md §4-B3.
 */
export function evaluateRepairGate(input: {
  errorsBefore: number;
  errorsAfter: number;
  before: EntityCounts;
  after: EntityCounts;
  /** The baseline had a renamable (R01) finding, so a context-name change is a
   * legitimate repair. Defaults to false ⇒ the name set must be preserved. */
  allowContextRename?: boolean;
}): {
  applied: boolean;
  reason:
    | "applied"
    | "no-error-reduction"
    | "structure-shrunk-or-context-drift";
} {
  if (input.errorsAfter >= input.errorsBefore) {
    return { applied: false, reason: "no-error-reduction" };
  }
  const contextExact = input.before.contextCount === input.after.contextCount;
  // contextNames are pre-sorted, so element-wise equality compares the sets.
  const contextSetEqual =
    input.before.contextNames.length === input.after.contextNames.length &&
    input.before.contextNames.every(
      (n, i) => n === input.after.contextNames[i],
    );
  const contextOk =
    contextExact && (input.allowContextRename === true || contextSetEqual);
  const noShrink =
    input.after.portCount >= input.before.portCount &&
    input.after.adapterCount >= input.before.adapterCount &&
    input.after.domainEntityCount >= input.before.domainEntityCount;
  if (!contextOk || !noShrink) {
    return { applied: false, reason: "structure-shrunk-or-context-drift" };
  }
  return { applied: true, reason: "applied" };
}

/**
 * R16 (description quality) and R17 (forAggregate validity) are computed from
 * Stage-3 state a name-only manifest cannot carry, so a manifest-level repair can
 * neither move them nor have them faithfully reconstructed. Drop them from the
 * gate's error comparison and the post-repair report so the gate judges only the
 * rules a manifest repair can act on (R18/R03/R05/R01). The suppression is a
 * UNIFORM reconstruction artifact (every port, not just synthesized ones), so it
 * conceals no asymmetric deficit. See the RCA doc §4-B2.
 */
export function stripReconstructionArtifacts(
  report: ValidationReport,
): ValidationReport {
  // Tag-anchored (findings are always `[Rxx] …`) so an R03/R18 finding whose
  // message merely mentions R16/R17 isn't dropped (PR #344 review).
  const keep = (finding: string): boolean => !/^\[R1[67]\]/.test(finding);
  const errors = report.errors.filter(keep);
  return {
    errors,
    warnings: report.warnings.filter(keep),
    passed: errors.length === 0,
  };
}
