import type {
  PortMap,
  AdapterBindings,
} from "../../../../domain/value-objects/pipeline-state";
import { normalizePortName } from "../../../../domain/index";
import type { StructuredConfig } from "./types";
import {
  ctxHasPreDefinedPorts,
  ctxHasPreDefinedAdapters,
  ctxIsSharedKernel,
} from "./context-predicates";
import {
  inferInboundPortType,
  inferOutboundPortType,
  inferAdapterType,
  inferAdapterImplements,
} from "./port-inference";
import { coercePortName, toEntryArray } from "./sanitize";

/**
 * Single-ownership advisory: a port NAME declared in the SAME direction (in/out)
 * by more than one context is a DDD ownership smell — each context wires its own
 * adapter to a "shared" contract whose owner is ambiguous. Surfaced as a warning
 * to ADDRESS (consolidate to one owner + a context-mapping, or give distinct
 * names), never auto-fixed. Inbound EVENT ports are exempt: multiple listeners of
 * one event is legitimate pub/sub fan-out, not contested ownership. (Cross-context
 * duplicates don't trip the per-context R04/R05 gate, so without this they're
 * invisible.)
 */
export function detectSharedPortOwnership(portMap: PortMap): string[] {
  const warnings: string[] = [];
  for (const slot of ["in", "out"] as const) {
    const owners = new Map<string, Set<string>>();
    for (const ctx of portMap.contexts) {
      for (const port of ctx[slot]) {
        if (slot === "in" && port.type === "event") continue;
        let set = owners.get(port.name);
        if (!set) owners.set(port.name, (set = new Set<string>()));
        set.add(ctx.contextName);
      }
    }
    for (const [name, ctxs] of owners) {
      if (ctxs.size < 2) continue;
      const list = [...ctxs].sort();
      warnings.push(
        `${slot === "in" ? "Inbound" : "Outbound"} port '${name}' is declared by ${ctxs.size} contexts (${list.join(", ")}) — in DDD a port has one owning context. Consolidate it to a single owner (the others depend via a context-mapping) or give them distinct names.`,
      );
    }
  }
  return warnings.sort();
}

export function buildPreDefinedPortMap(config: StructuredConfig): PortMap {
  // Coerce + drop un-nameable entries so a typed-object port doesn't throw the
  // whole rebuild; discards are reported separately (collectMalformedManifestEntries).
  const names = (entries: unknown): string[] =>
    toEntryArray(entries)
      .map(coercePortName)
      .filter((n): n is string => n !== null);
  return {
    contexts: config.bounded_contexts
      .filter(ctxHasPreDefinedPorts)
      // R09: a shared-kernel owns no ports, even when the imported spec declares
      // some — drop them so the output matches Stage 3's "no ports" recognition.
      .filter((ctx) => !ctxIsSharedKernel(ctx))
      .map((ctx) => {
        // Prefer the author's declared description (dialect sidecar) — the
        // name-derived stub is a last resort and reads as trivial to R16.
        const declaredDesc = ctx.layers?.application?.port_descriptions ?? {};
        const describe = (name: string) => {
          const text: unknown = Object.hasOwn(declaredDesc, name)
            ? declaredDesc[name]
            : undefined;
          return typeof text === "string" ? text : name.replace(/Port$/, "");
        };
        return {
          contextName: ctx.name,
          in: names(ctx.layers?.application?.ports?.in).map((name) => ({
            name,
            type: inferInboundPortType(name),
            description: describe(name),
          })),
          out: names(ctx.layers?.application?.ports?.out).map((name) => ({
            name,
            type: inferOutboundPortType(name),
            description: describe(name),
          })),
        };
      }),
  };
}

export function buildPreDefinedAdapterBindings(
  config: StructuredConfig,
  portMap: PortMap,
  onAdvisory?: (message: string) => void,
): AdapterBindings {
  return {
    contexts: config.bounded_contexts
      .filter(ctxHasPreDefinedAdapters)
      // R09: a shared-kernel owns no adapters either — drop pre-defined ones.
      .filter((ctx) => !ctxIsSharedKernel(ctx))
      .map((ctx) => {
        const ctxPorts = portMap.contexts.find(
          (p) => p.contextName === ctx.name,
        );
        const portNames = [
          ...(ctxPorts?.in ?? []).map((p) => p.name),
          ...(ctxPorts?.out ?? []).map((p) => p.name),
        ];
        // Author-declared bindings (dialect sidecar) win over name inference:
        // inference is same-context containment only and left every alvaro-ai
        // adapter unbound. A declared target is honored when it resolves to a
        // port in this context's map (the dialect mapper seeds cross-context
        // targets locally, so declared bindings resolve here by construction);
        // an unresolvable declaration falls back to inference rather than
        // carrying a dangling reference into the R04/R06 gates.
        const declared = ctx.layers?.infrastructure?.adapter_implements ?? {};
        const resolveDeclared = (adapterName: string): string | undefined => {
          const target = Object.hasOwn(declared, adapterName)
            ? declared[adapterName]
            : undefined;
          if (!target) return undefined;
          const normalizedTarget = normalizePortName(target);
          return portNames.find(
            (p) => normalizePortName(p) === normalizedTarget,
          );
        };
        // R04 allows exactly one adapter per port, but a declared prod + mock
        // pair implementing the same port is a legitimate authoring pattern
        // (alvaro-ai: RealESRGANAdapter + MockUpscaleAdapter → UpscalePort).
        // Keep the FIRST implementer bound, leave later ones unbound (the
        // adapter itself stays in the manifest), and disclose — the same
        // auto-resolve-and-disclose treatment as R01/R03/R12, instead of
        // failing the import with a true-by-rule R04 the user must resolve by
        // deleting their own mock.
        //
        // Two passes, so DECLARED bindings claim their ports before any
        // inference runs: in a single pass an earlier adapter's INFERRED
        // binding could claim a port out from under a later adapter's explicit
        // declaration, inverting the declared-over-inferred precedence this
        // function exists to provide.
        const adapterNames = toEntryArray(ctx.layers?.infrastructure?.adapters)
          .map(coercePortName)
          .filter((name): name is string => name !== null);
        const boundPorts = new Set<string>();
        const declaredClaims = new Map<string, string>();
        for (const name of adapterNames) {
          if (declaredClaims.has(name)) continue;
          const target = resolveDeclared(name);
          if (!target) continue;
          if (boundPorts.has(target)) {
            declaredClaims.set(name, "");
            onAdvisory?.(
              `Port '${target}' in context '${ctx.name}' has multiple declared implementers — kept the first and left '${name}' unbound (R04 allows exactly one adapter per port). If '${name}' is a test double, remove it from the spec's adapters list.`,
            );
          } else {
            boundPorts.add(target);
            declaredClaims.set(name, target);
          }
        }
        return {
          contextName: ctx.name,
          adapters: adapterNames.map((name) => {
            const adapterType = inferAdapterType(name);
            let bound: string;
            const declared = declaredClaims.get(name);
            if (declared !== undefined) {
              bound = declared;
            } else {
              // Inference must also respect already-claimed ports — a mixed
              // declared+inferred pair on one port is the same R04 collision
              // through a side door (an UNDECLARED mock whose name contains
              // the port core infers straight into the declared port).
              const inferred = inferAdapterImplements(name, portNames);
              if (inferred && boundPorts.has(inferred)) {
                bound = "";
                onAdvisory?.(
                  `Port '${inferred}' in context '${ctx.name}' already has an implementer — left '${name}' (name-inferred binding) unbound (R04 allows exactly one adapter per port). Declare an explicit binding in the spec if '${name}' should own a different port.`,
                );
              } else {
                bound = inferred;
                if (inferred) boundPorts.add(inferred);
              }
            }
            return {
              name,
              type: adapterType ?? "adapter",
              implements: bound,
              adapterType,
            };
          }),
        };
      }),
  };
}
