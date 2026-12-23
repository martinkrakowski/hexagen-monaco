import type { NormalizedPrompt } from "../../../../domain/value-objects/pipeline-state";
import type { StructuredConfig } from "./types";

export function buildNormalizedPromptFromConfig(
  config: StructuredConfig,
): NormalizedPrompt {
  // Gather technology hints from app responsibilities and deployment targets
  const techHints = (config.apps ?? []).flatMap(
    (app) => app.responsibilities ?? [],
  );
  const deploymentTargets = (config.apps ?? [])
    .filter((app) => Boolean(app.deployment))
    .map((app) => app.deployment as string);
  const frameworks = (config.apps ?? [])
    .filter((app) => Boolean(app.framework))
    .map((app) => `${app.framework}${app.version ? ` ${app.version}` : ""}`);
  const authSystems = (config.apps ?? [])
    .filter((app) => Boolean(app.auth))
    .map((app) => app.auth as string);

  const platformTech = [...new Set([...frameworks, ...authSystems])].filter(
    Boolean,
  );

  const runtimeConcerns = [
    ...new Set([...techHints, ...deploymentTargets]),
  ].filter(Boolean);

  // Build intent from context responsibilities
  const intentParts = config.bounded_contexts
    .slice(0, 5)
    .map((ctx) => ctx.responsibility ?? ctx.name);
  const intent = config.project
    ? `${config.project}: ${intentParts.join("; ")}`
    : intentParts.join("; ");

  return {
    intent,
    projectName: config.project,
    explicitTechnologies: platformTech,
    runtimeConcerns,
    explicitPatterns: [],
    ambiguities: [],
    isStructuredConfig: true,
  };
}
