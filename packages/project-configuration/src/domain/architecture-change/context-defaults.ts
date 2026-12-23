import type { BoundedContext } from "../../schema.js";

// What a new bounded context starts with. It lives here so that code outside
// the web app can build contexts exactly as the wizard does.

export type UiFramework = NonNullable<BoundedContext["uiFramework"]>;
export type InfrastructureTarget = NonNullable<
  BoundedContext["infrastructureTarget"]
>;

export interface ApplicationsSelection {
  uiFramework: UiFramework;
  infrastructureTarget: InfrastructureTarget;
}

export interface ApplicationsCollapse extends ApplicationsSelection {
  /** Two or more contexts carried different non-empty UI frameworks. */
  uiDiverged: boolean;
  /** Two or more contexts carried different non-empty infra targets. */
  infraDiverged: boolean;
}

/** The project-level choices (ADR-0041) a new context inherits. */
export interface ContextDefaults {
  uiFramework?: BoundedContext["uiFramework"];
  infrastructureTarget?: BoundedContext["infrastructureTarget"];
}

/** For an unset field only; `"none"` (no API backend) is a choice and stays. */
const DEFAULT_INFRA_TARGET: InfrastructureTarget = "nitro";

/**
 * The project-wide selection read from the per-context fields (ADR-0041 D4, not
 * a data migration). For each field the first non-empty value wins. With none,
 * the UI stays `""` (headless) and the infra target is `nitro`. Divergence is
 * reported, never an error.
 */
export function collapseApplications(
  contexts: readonly Pick<
    BoundedContext,
    "uiFramework" | "infrastructureTarget"
  >[],
): ApplicationsCollapse {
  const uiValues = contexts
    .map((c) => c.uiFramework)
    .filter((v): v is UiFramework => Boolean(v));
  const infraValues = contexts
    .map((c) => c.infrastructureTarget)
    .filter((v): v is InfrastructureTarget => Boolean(v));

  return {
    uiFramework: uiValues[0] ?? "",
    infrastructureTarget: infraValues[0] ?? DEFAULT_INFRA_TARGET,
    uiDiverged: new Set(uiValues).size > 1,
    infraDiverged: new Set(infraValues).size > 1,
  };
}

/**
 * The defaults for a context added next to `existing`. With no context to
 * inherit from, nothing is passed on and the single-app preset applies:
 * collapsing an empty list would yield a headless project.
 */
export function inheritedContextDefaults(
  existing: readonly Pick<
    BoundedContext,
    "uiFramework" | "infrastructureTarget"
  >[],
): ContextDefaults {
  if (existing.length === 0) return {};
  const { uiFramework, infrastructureTarget } = collapseApplications(existing);
  return { uiFramework, infrastructureTarget };
}

/** A fresh, unnamed bounded context (preset: Next.js + Nitro). */
export function createBoundedContext(
  id: string,
  defaults: ContextDefaults = {},
): BoundedContext {
  return {
    id,
    name: "",
    description: "",
    infrastructureTarget: defaults.infrastructureTarget ?? "nitro",
    coreDomainEntities: [],
    valueObjects: [],
    domainEvents: [],
    entities: [],
    useCases: [],
    portConfiguration: {
      inboundPorts: [],
      outboundPorts: [],
    },
    apiFramework: "NestJS",
    uiFramework: defaults.uiFramework ?? "Next.js",
    persistenceAdapter: "",
    messagingAdapter: "",
    telemetryProvider: "",
    externalApiPorts: [],
    llmProviders: [],
    blockchainNetworks: [],
    authenticationProvider: "",
    emailService: "",
    paymentGateway: "",
    storageProvider: "",
    searchService: "",
    webhookEndpoints: [],
  };
}
