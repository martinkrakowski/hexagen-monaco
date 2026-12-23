import type { FeatureReport } from "../../../domain/index.js";
import type { FeatureId } from "../../../domain/value-objects/feature-id.js";
import type { Result } from "@hexagen/shared";

export interface ReportRepositoryPort {
  /** Writes a new report; fails when the feature already has one. */
  create(report: FeatureReport, projectRoot: string): Promise<Result<void>>;
  save(report: FeatureReport, projectRoot: string): Promise<Result<void>>;
  load(
    featureId: FeatureId,
    projectRoot: string,
  ): Promise<Result<FeatureReport | null>>;
  appendPhaseReport(
    featureId: FeatureId,
    phase: string,
    content: string,
    projectRoot: string,
  ): Promise<Result<void>>;
}
