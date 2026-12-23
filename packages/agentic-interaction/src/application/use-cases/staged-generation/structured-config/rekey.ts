import type { DomainAnalysis } from "../../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../../domain/index";
import type { StructuredConfig } from "./types";

/**
 * Re-key the reused stage-1 domain analysis to the REPAIRED context names so a
 * renamed context's members re-attach under their new name during Stage-5's
 * subdomain-match enrichment (assembly:115) instead of orphaning to an EMPTY
 * `layers.domain` (silent domain-model loss; the gate counts contexts/ports/
 * adapters, not domain members, so it can't catch it). Caught in PR #344 review.
 *
 * The re-key is keyed on each member's OLD SUBDOMAIN, never on its NAME: a flat
 * member-name → context map collapses shared value-object names (e.g. `Address`
 * legitimately owned by two contexts) onto one entry — last-write-wins — which
 * drops one context's domain and duplicates it in the other, on ANY applied
 * repair (not only renames). Keying on the old subdomain keeps same-named members
 * in different contexts independent. An additive (no-rename) repair is a strict
 * no-op. (PR #344 collision blocker.)
 */
export function rekeyDomainAnalysisToManifest(
  stage1: DomainAnalysis,
  manifest: StructuredConfig,
): DomainAnalysis {
  // OLD domain members grouped by their current stage-1 subdomain.
  const oldByNorm = new Map<string, { name: string; members: Set<string> }>();
  for (const item of [
    ...(stage1.aggregateRoots ?? []),
    ...(stage1.entities ?? []),
    ...(stage1.valueObjects ?? []),
  ]) {
    if (!item.subdomain) continue;
    const key = normalizeContextName(item.subdomain);
    let entry = oldByNorm.get(key);
    if (!entry)
      oldByNorm.set(
        key,
        (entry = { name: item.subdomain, members: new Set() }),
      );
    entry.members.add(item.name);
  }

  // NEW context names + their (name-only) domain members from the repaired manifest.
  const newByNorm = new Map<string, { name: string; members: Set<string> }>();
  for (const ctx of manifest.bounded_contexts) {
    const domain = ctx.layers?.domain as
      | { entities?: unknown; value_objects?: unknown }
      | undefined;
    const members = new Set<string>();
    for (const n of [
      ...(Array.isArray(domain?.entities) ? domain.entities : []),
      ...(Array.isArray(domain?.value_objects) ? domain.value_objects : []),
    ]) {
      if (typeof n === "string") members.add(n);
    }
    newByNorm.set(normalizeContextName(ctx.name), { name: ctx.name, members });
  }

  // Only old contexts whose name no longer exists in the manifest were renamed
  // away; an unchanged name keeps its subdomain untouched. No disappearance ⇒
  // nothing to re-key ⇒ no-op (the additive-repair fast path).
  const renamedOldNorms = [...oldByNorm.keys()].filter(
    (k) => !newByNorm.has(k),
  );
  if (renamedOldNorms.length === 0) return stage1;

  // Candidate new names = manifest contexts that aren't an unchanged old name.
  const candidateNewNorms = [...newByNorm.keys()].filter(
    (k) => !oldByNorm.has(k),
  );

  // Greedily pair each renamed-away old context to the new context sharing the
  // most domain members (a rename preserves the member set). Deterministic:
  // process old names sorted, break overlap ties by the smaller new name.
  const oldNormToNewName = new Map<string, string>();
  const taken = new Set<string>();
  for (const oldNorm of [...renamedOldNorms].sort()) {
    const oldMembers = oldByNorm.get(oldNorm)!.members;
    let best: { norm: string; overlap: number } | undefined;
    for (const newNorm of candidateNewNorms) {
      if (taken.has(newNorm)) continue;
      let overlap = 0;
      for (const m of newByNorm.get(newNorm)!.members) {
        if (oldMembers.has(m)) overlap++;
      }
      if (
        overlap > 0 &&
        (best === undefined ||
          overlap > best.overlap ||
          (overlap === best.overlap && newNorm < best.norm))
      ) {
        best = { norm: newNorm, overlap };
      }
    }
    if (best) {
      oldNormToNewName.set(oldNorm, newByNorm.get(best.norm)!.name);
      taken.add(best.norm);
    }
  }
  if (oldNormToNewName.size === 0) return stage1;

  const rekey = <T extends { name: string; subdomain?: string }>(
    item: T,
  ): T => {
    if (!item.subdomain) return item;
    const newName = oldNormToNewName.get(normalizeContextName(item.subdomain));
    return newName !== undefined ? { ...item, subdomain: newName } : item;
  };
  return {
    ...stage1,
    ...(stage1.aggregateRoots
      ? { aggregateRoots: stage1.aggregateRoots.map(rekey) }
      : {}),
    ...(stage1.entities ? { entities: stage1.entities.map(rekey) } : {}),
    ...(stage1.valueObjects
      ? { valueObjects: stage1.valueObjects.map(rekey) }
      : {}),
  };
}
