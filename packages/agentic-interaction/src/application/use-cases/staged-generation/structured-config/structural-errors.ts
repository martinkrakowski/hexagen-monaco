import type {
  PortMap,
  AdapterBindings,
} from "../../../../domain/value-objects/pipeline-state";
import { normalizeContextName } from "../../../../domain/index";
import {
  buildPortAdapterCounts,
  portCoverageErrorsForContext,
} from "../../../../domain/manifest/port-adapter-coverage";
import { isBannedContextName } from "../../../../domain/prompts/architecture-contract";

/**
 * Deterministic structural gate — checks R01–R09 against the assembled
 * stage-3/4 data. Used by the Stage-7 repair gate in place of a second LLM
 * Stage-6 call so the before/after error counts are stable across runs.
 *
 * Covers every rule a manifest-level repair op can touch:
 *   R01 banned context name · R02 no inbound port · R03 no repository port
 *   R04/R05 port lacks exactly-one adapter · R06 cross-context implements
 *   R07 dangling depends_on · R08 empty workspace · R09 shared-kernel has ports
 *
 * NOT a full validation: semantic / fidelity rules (R10–R15 including
 * event-pairing and intent reflection) require LLM context and are left to the
 * user-facing Stage-6 pass. R16/R17/R18 are handled by collectPortQualityIssues
 * inside Stage-6 and are not re-checked here (they survive stripReconstructionArtifacts).
 */
export function structuralManifestErrors(
  portMap: PortMap,
  adapterBindings: AdapterBindings,
  parsedManifest: Record<string, unknown>,
): string[] {
  const errors: string[] = [];

  // Typed view of the assembled manifest's bounded contexts (R07/R08/R09 type lookup).
  const rawContexts = Array.isArray(parsedManifest.bounded_contexts)
    ? (parsedManifest.bounded_contexts as Array<{
        name?: unknown;
        type?: unknown;
        depends_on?: unknown;
      }>)
    : [];

  // name → type lookup (normalized) for shared-kernel detection in R02/R03/R09.
  const contextTypeByNorm = new Map<string, string>();
  for (const ctx of rawContexts) {
    if (typeof ctx.name === "string") {
      contextTypeByNorm.set(
        normalizeContextName(ctx.name),
        typeof ctx.type === "string" ? ctx.type : "",
      );
    }
  }

  // All known context names (normalized) for R07 dangling-dependency check.
  const knownContextNorms = new Set(contextTypeByNorm.keys());

  // Per-context adapter counts: contextNorm → portName → # adapters implementing
  // it. Extracted to port-adapter-coverage.ts (shared with the Stage-6 review's
  // deterministic R04/R05 recompute); the empty-implements skip lives there.
  const portAdapterCount = buildPortAdapterCounts(adapterBindings);

  // Per-context port-name sets for the R06 cross-context check. A single global
  // name→owner map mis-attributes a port name that two contexts both define
  // (last writer wins), producing a false R06 for the other context's own
  // adapter; per-context membership is collision-safe.
  const portsByContext = new Map<string, Set<string>>();
  const allPortNames = new Set<string>();
  for (const ctx of portMap.contexts) {
    const ctxNorm = normalizeContextName(ctx.contextName);
    const set = portsByContext.get(ctxNorm) ?? new Set<string>();
    for (const p of [...ctx.in, ...ctx.out]) {
      set.add(p.name);
      allPortNames.add(p.name);
    }
    portsByContext.set(ctxNorm, set);
  }

  // Per-context checks (R01–R05, R09).
  for (const ctx of portMap.contexts) {
    // A malformed/partial repaired manifest can yield contextName: undefined
    // (buildPreDefinedPortMap maps ctx.name verbatim). Skip it — isBannedContextName
    // tokenizes the name and would throw, crashing the gate instead of failing
    // safe to keepOriginal().
    if (typeof ctx.contextName !== "string") continue;
    const ctxNorm = normalizeContextName(ctx.contextName);
    const isSharedKernel = contextTypeByNorm.get(ctxNorm) === "shared-kernel";

    // R01: banned context name.
    if (isBannedContextName(ctx.contextName)) {
      errors.push(
        `[R01] Context '${ctx.contextName}' contains a banned technology token.`,
      );
    }

    if (isSharedKernel) {
      // R09: shared-kernel contexts must have no ports.
      if (ctx.in.length > 0 || ctx.out.length > 0) {
        errors.push(
          `[R09] Context '${ctx.contextName}' is a shared-kernel but has ${ctx.in.length} inbound and ${ctx.out.length} outbound ports.`,
        );
      }
      continue; // R02/R03/R04/R05 do not apply to shared-kernels.
    }

    // R02: at least one inbound port.
    if (ctx.in.length === 0) {
      errors.push(`[R02] Context '${ctx.contextName}' has no inbound ports.`);
    }

    // R03: at least one outbound repository port.
    if (!ctx.out.some((p) => p.type === "repository")) {
      errors.push(
        `[R03] Context '${ctx.contextName}' has no outbound repository port.`,
      );
    }

    // R04/R05: each port must have exactly one adapter implementing it
    // (counted within this context only — see port-adapter-coverage.ts).
    errors.push(
      ...portCoverageErrorsForContext(
        ctx,
        portAdapterCount.get(ctxNorm) ?? new Map<string, number>(),
      ),
    );
  }

  // Portless contexts: buildPreDefinedPortMap drops contexts with no ports, so a
  // context present in the manifest but ABSENT from portMap is portless and
  // still violates R02/R03 (and R01 if its name is banned). Catch them here —
  // otherwise a repair could make a context's R02/R03 "disappear" by orphaning
  // its ports and the gate would accept a still-broken manifest.
  const portMapNorms = new Set(
    portMap.contexts.map((c) => normalizeContextName(c.contextName)),
  );
  for (const ctx of rawContexts) {
    if (typeof ctx.name !== "string") continue;
    const ctxNorm = normalizeContextName(ctx.name);
    if (portMapNorms.has(ctxNorm)) continue; // handled by the per-context loop
    if (contextTypeByNorm.get(ctxNorm) === "shared-kernel") continue; // portless shared-kernel is valid
    if (isBannedContextName(ctx.name)) {
      errors.push(
        `[R01] Context '${ctx.name}' contains a banned technology token.`,
      );
    }
    errors.push(`[R02] Context '${ctx.name}' has no inbound ports.`);
    errors.push(`[R03] Context '${ctx.name}' has no outbound repository port.`);
  }

  // R06: no adapter implements a port that belongs to a DIFFERENT context. An
  // adapter is fine when its OWN context owns the port (even if another context
  // also has a port by that name), so check own-context membership — fire only
  // when the port is absent from the adapter's context but owned elsewhere.
  for (const ctxAdapters of adapterBindings.contexts) {
    const ctxNorm = normalizeContextName(ctxAdapters.contextName);
    const ownPorts = portsByContext.get(ctxNorm) ?? new Set<string>();
    for (const adapter of ctxAdapters.adapters) {
      if (!adapter.implements) continue;
      if (
        !ownPorts.has(adapter.implements) &&
        allPortNames.has(adapter.implements)
      ) {
        errors.push(
          `[R06] Adapter '${adapter.name}' in '${ctxAdapters.contextName}' implements '${adapter.implements}' which belongs to a different context.`,
        );
      }
    }
  }

  // R07: every depends_on reference must point to an existing context name.
  for (const ctx of rawContexts) {
    const deps = Array.isArray(ctx.depends_on) ? ctx.depends_on : [];
    for (const dep of deps) {
      if (
        typeof dep === "string" &&
        !knownContextNorms.has(normalizeContextName(dep))
      ) {
        errors.push(
          `[R07] Context '${ctx.name}' depends_on '${dep}' which does not exist.`,
        );
      }
    }
  }

  // R08: workspace name (system) and description (scope) must be non-empty.
  // Aligned to the schema's `workspace:` block — which this check's message
  // has always named — with the legacy top-level `system`/`scope` as the
  // fallback. The assembler emits both, workspace-derived
  // (draft-to-manifest.transform.ts), so R08 still never fires post-assembly;
  // reading only system/scope flagged manifests that carry a populated
  // `workspace:` block but no top-level `system` as incomplete.
  const workspace =
    typeof parsedManifest.workspace === "object" &&
    parsedManifest.workspace !== null
      ? (parsedManifest.workspace as { name?: unknown; description?: unknown })
      : {};
  const nonEmpty = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const system = nonEmpty(workspace.name) || nonEmpty(parsedManifest.system);
  const scope =
    nonEmpty(workspace.description) || nonEmpty(parsedManifest.scope);
  if (!system || !scope) {
    // Name BOTH empty fields, not just the first — when system and scope are
    // both empty the single-field message hid the second (qodo #351).
    const missing = [
      !system && "system name (workspace.name)",
      !scope && "scope (workspace.description)",
    ]
      .filter(Boolean)
      .join(" and ");
    // "are" for the compound subject when both fields are missing.
    const verb = !system && !scope ? "are" : "is";
    errors.push(`[R08] Workspace is incomplete — ${missing} ${verb} empty.`);
  }

  return errors;
}
