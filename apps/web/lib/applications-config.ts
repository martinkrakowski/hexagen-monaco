import {
  collapseApplications,
  type ApplicationsCollapse,
  type ApplicationsSelection,
  type BoundedContext,
  type InfrastructureTarget,
  type UiFramework,
} from "@hexagen/project-configuration";

/**
 * Project-level Applications selection (ADR-0041). UI framework + API/infra
 * target are a single project-wide choice presented in the Applications step;
 * they are NOT per-context concerns. The persisted source of truth remains the
 * per-context `uiFramework` / `infrastructureTarget` fields — the Applications
 * step fans this selection out to every context so `deriveApps` collapses them
 * into one `web` + one `api`. Reading the selection back
 * (`collapseApplications`) lives in `@hexagen/project-configuration`.
 */
export { collapseApplications };
export type {
  ApplicationsCollapse,
  ApplicationsSelection,
  InfrastructureTarget,
  UiFramework,
};

/**
 * Fan the single Applications selection out to every bounded context (ADR-0041
 * D1). Returns a new array — callers persist it via react-hook-form `setValue`,
 * the single state path. Driven infra (persistence / messaging / telemetry) and
 * all other per-context fields are preserved untouched.
 */
export function fanOutApplications<
  T extends Pick<BoundedContext, "uiFramework" | "infrastructureTarget">,
>(contexts: readonly T[], selection: ApplicationsSelection): T[] {
  return contexts.map((context) => ({
    ...context,
    uiFramework: selection.uiFramework,
    infrastructureTarget: selection.infrastructureTarget,
  }));
}
