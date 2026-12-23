import type { FeatureReport } from "../../domain/index.js";
import { isReportPhase } from "../../domain/value-objects/report-phase.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPhase = (value: unknown): boolean =>
  typeof value === "string" && isReportPhase(value);

const isTime = (value: unknown): boolean => Number.isFinite(value);

const isTransition = (value: unknown): boolean =>
  isRecord(value) &&
  (value.from === null || isPhase(value.from)) &&
  isPhase(value.to) &&
  isTime(value.occurredAt);

/** Whether parsed JSON is the report of `featureId`, as this package writes it. */
export const isFeatureReport = (
  value: unknown,
  featureId: string,
): value is FeatureReport => {
  if (!isRecord(value) || !isRecord(value.manifest)) return false;
  const manifest = value.manifest;
  return (
    value.id === featureId &&
    manifest.featureId === featureId &&
    isPhase(value.currentPhase) &&
    manifest.currentPhase === value.currentPhase &&
    isTime(value.createdAt) &&
    isTime(value.updatedAt) &&
    isTime(manifest.createdAt) &&
    isTime(manifest.updatedAt) &&
    Array.isArray(manifest.phaseHistory) &&
    manifest.phaseHistory.every(isTransition)
  );
};
