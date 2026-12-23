import type {
  InboundPortType,
  OutboundPortType,
  PortDefinition,
  AdapterBinding,
} from "../../../../domain/value-objects/pipeline-state";
import type { StructuredConfig } from "./types";

// Exported for direct unit testing: the Stage-7 manifest-repair re-validation
// (B1a in docs/planning/stage7-repair-rca-and-remediation.md) rebuilds the port
// map from a name-only manifest, so these name→type inferences become
// load-bearing — an R03 "add a repository port" fix works only if a `…Repository`
// name classifies as `repository` here.
export function inferInboundPortType(name: string): InboundPortType {
  const l = name.toLowerCase();
  if (l.includes("event") || l.endsWith("eventport")) return "event";
  if (
    l.includes("query") ||
    l.startsWith("get") ||
    l.startsWith("find") ||
    l.startsWith("list")
  )
    return "query";
  return "command";
}

export function inferOutboundPortType(name: string): OutboundPortType {
  const l = name.toLowerCase();
  // "reposit" can't false-match "report"; the bare "repo" shorthand is matched
  // only as a TRAILING token (…Repo / …RepoPort) so e.g. ReportPublisherPort
  // classifies as a publisher, not a repository (PR #344 review).
  if (l.includes("reposit") || /repo(port)?$/.test(l)) return "repository";
  if (l.includes("publish")) return "publisher";
  if (l.includes("notif")) return "notifier";
  return "external-client";
}

/**
 * Deterministically derive outbound ports for a context from its source
 * config. Used when Stage 3 (LLM port mapping) fails for a context and the
 * fallback path takes over — without this, the context would be emitted
 * with no outbound ports at all (the empty array gets stripped by the YAML
 * serializer, leaving the architecture incomplete).
 *
 * Derivation rules:
 *   - Each aggregate root            → `{Root}RepositoryPort`
 *   - events_published (non-empty)   → `{FirstRootOrCtx}EventPublisherPort`
 *   - Channel-style enum value object (name contains "Channel", underlying
 *     is enum) → one `{Channel}NotifierPort` per enum value
 */
export function deriveOutboundPortsFromConfig(
  config: StructuredConfig,
  contextName: string,
): PortDefinition[] {
  const ctx = config.bounded_contexts.find((c) => c.name === contextName);
  if (!ctx) return [];

  const ports: PortDefinition[] = [];

  // 1. Repository ports — one per aggregate root.
  const roots = (ctx.aggregates ?? []).filter((a) => a.root !== false);
  for (const root of roots) {
    ports.push({
      name: `${root.name}RepositoryPort`,
      type: "repository",
      description: `Persistence for ${root.name} aggregate`,
      forAggregate: root.name,
    });
  }

  // 2. Publisher port — only if the context actually publishes events.
  const publishedEvents = ctx.events_published ?? [];
  if (publishedEvents.length > 0) {
    const prefix = roots[0]?.name ?? contextName;
    ports.push({
      name: `${prefix}EventPublisherPort`,
      type: "publisher",
      description: `Publishes domain events: ${publishedEvents.join(", ")}`,
    });
  }

  // 3. Channel notifier ports — for "delivery"-style contexts that declare
  // a DeliveryChannel-like enum value object.
  for (const vo of ctx.value_objects ?? []) {
    const isChannelLike =
      /channel/i.test(vo.name) &&
      vo.underlying === "enum" &&
      Array.isArray(vo.values) &&
      vo.values.length > 0;
    if (!isChannelLike) continue;
    for (const channel of vo.values! as unknown[]) {
      // An unquoted YAML value may be a number or a boolean; an entry that is
      // not a plain value names no channel.
      if (channel === null || typeof channel === "object") continue;
      const pascal = String(channel)
        .split(/[_\s-]+/)
        .filter(Boolean)
        .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
        .join("");
      ports.push({
        name: `${pascal}NotifierPort`,
        type: "notifier",
        description: `${pascal} channel delivery`,
      });
    }
  }

  return ports;
}

export function inferAdapterType(name: string): AdapterBinding["adapterType"] {
  const l = name.toLowerCase();
  if (l.includes("repo") || l.includes("reposit")) return "Repository";
  if (l.includes("controller")) return "Controller";
  if (l.includes("listener")) return "Listener";
  if (l.includes("publisher")) return "Publisher";
  if (l.includes("client")) return "HttpClient";
  if (l.includes("notif")) return "Notifier";
  return undefined;
}

export function inferAdapterImplements(
  adapterName: string,
  portNames: string[],
): string {
  // Adapter names follow `{Tech?}{Context?}{PortConcept}{Controller|Listener?}Adapter`.
  // The OUTBOUND type word (Repository/Publisher/Notifier/Client) is part of the
  // PORT name too, so it must be KEPT; only a tech prefix, the inbound-only
  // Controller/Listener qualifier, and the `Adapter` suffix are noise. Stripping
  // the type word — as this once did — collapsed `AuditTrailNotifierAdapter` to
  // "audittrail", which then greedily mis-matched `GetAuditTrailQueryPort`, and
  // made `…RepositoryAdapter` stop matching `…RepositoryPort` once R12 prefixed a
  // context name for uniqueness (phantom R04/R05 on adapters that are right there).
  const core = adapterName
    // Strip a leading infrastructure TECHNOLOGY that precedes the domain concept
    // (`PostgresOrderRepositoryAdapter` → `OrderRepository`). NOT `Email` — it's a
    // notification CHANNEL, so a bare `EmailNotifierAdapter` would collapse to
    // "notifier" and tie across every `…NotifierPort` (order-dependent misbind);
    // left intact it goes honestly unbound, while a real `EmailOrderNotifierAdapter`
    // still binds `OrderNotifierPort` by containment below.
    .replace(
      /^(Postgres|Mysql|Redis|Rabbit(MQ)?|Mqtt|Express|Axios|Supabase|Stripe|Vercel|FlyIO)/i,
      "",
    )
    .replace(/(Controller|Listener)?Adapter$/i, "")
    .toLowerCase();
  if (!core) return "";

  // Longest-containment wins: the adapter core and a port's core (sans `Port`)
  // must be one a substring of the other — this spans both the abbreviated shape
  // (`StockAdapter` → `StockRepositoryPort`) and the R12-prefixed shape
  // (`ReviewLifecycleMachineContextRepositoryAdapter` → `MachineContextRepositoryPort`).
  // Among all matches we keep the LONGEST overlap, so a specific port beats an
  // incidental short substring (e.g. `ExternalPipelineClientAdapter` binds
  // `ExternalPipelineClientPort`, not the shorter inbound `PipelinePort`).
  let best = "";
  let bestOverlap = 0;
  let bestExact = false;
  for (const portName of portNames) {
    const portCore = portName.replace(/Port$/i, "").toLowerCase();
    if (!portCore) continue;
    if (!core.includes(portCore) && !portCore.includes(core)) continue;
    const overlap = Math.min(core.length, portCore.length);
    const exact = portCore === core;
    // Longer overlap wins; on a TIE, an exact match beats a longer *containing*
    // port (e.g. `OrderRepositoryAdapter` → `OrderRepositoryPort`, not
    // `OrderRepositoryExtendedPort`) so the pick isn't portNames-order-dependent.
    if (
      overlap > bestOverlap ||
      (overlap === bestOverlap && exact && !bestExact)
    ) {
      best = portName;
      bestOverlap = overlap;
      bestExact = exact;
    }
  }
  // No name match → leave UNBOUND ("") rather than misattributing: an empty
  // implements is skipped by the R04/R05 count loop, so the unmatched port
  // surfaces honestly as uncovered instead of hiding behind a wrong binding.
  return best;
}
