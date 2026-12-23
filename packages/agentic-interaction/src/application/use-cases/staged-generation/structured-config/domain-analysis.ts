import type {
  DomainAnalysis,
  AggregateRoot,
  DomainEntity,
  DomainEvent,
  DomainValueObject,
} from "../../../../domain/value-objects/pipeline-state";
import type { StructuredConfig } from "./types";

export function buildDomainAnalysisFromConfig(
  config: StructuredConfig,
): DomainAnalysis {
  const aggregateRoots: AggregateRoot[] = [];
  const entities: DomainEntity[] = [];
  const valueObjects: DomainValueObject[] = [];
  const domainEvents: DomainEvent[] = [];
  const useCases: DomainAnalysis["useCases"] = [];

  for (const ctx of config.bounded_contexts) {
    const subdomain = ctx.name;

    // Aggregates
    for (const agg of ctx.aggregates ?? []) {
      if (agg.root !== false) {
        // root: true or root: undefined → treat as aggregate root
        aggregateRoots.push({
          name: agg.name,
          subdomain,
          identityFields: (agg.fields ?? [])
            .filter((f) => f.key === true)
            .map((f) => f.name),
        });
      } else {
        // root: false → child entity
        entities.push({
          name: agg.name,
          subdomain,
          parentAggregate: agg.parent ?? subdomain,
        });
      }
    }

    // Value objects
    for (const vo of ctx.value_objects ?? []) {
      const rules: string[] = [];
      if (vo.immutable) rules.push("immutable");
      if (vo.generated) rules.push("system-generated");
      if (vo.underlying === "enum" && vo.values) {
        rules.push(`values: [${vo.values.join(", ")}]`);
      }
      if (vo.rules) rules.push(...vo.rules);
      valueObjects.push({
        name: vo.name,
        subdomain,
        rules: rules.join("; ") || undefined,
      });
    }

    // Domain events published
    for (const event of ctx.events_published ?? []) {
      domainEvents.push({
        name: event,
        emitter: subdomain,
        trigger: undefined,
      });
    }
  }

  // Use cases from the top-level use_cases map
  const useCasesMap = config.use_cases ?? {};
  for (const [contextName, ucs] of Object.entries(useCasesMap)) {
    // Handle both single use case object and array of use cases
    const ucArray = Array.isArray(ucs) ? ucs : [ucs];
    for (const uc of ucArray) {
      const actor = Array.isArray(uc.actor)
        ? uc.actor.join(", ")
        : (uc.actor ?? "system");
      useCases.push({
        name: uc.name,
        subdomain: contextName,
        actor,
        commandName: uc.command,
      });
    }
  }

  return {
    // Legacy fields for backward compat
    verbs: useCases.map((uc) => uc.name),
    nouns: config.bounded_contexts.map((ctx) => ctx.name),
    subdomains: config.bounded_contexts.map((ctx) => ctx.name),
    // New DDD fields
    aggregateRoots,
    entities,
    valueObjects,
    domainEvents,
    useCases,
  };
}
