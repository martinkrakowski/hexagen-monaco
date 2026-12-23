import { Branded } from "@hexagen/shared";
import { FeatureIdValidationError } from "../errors.js";

export type FeatureId = Branded<string, "FeatureId">;

const FEATURE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FEATURE_ID_MAX_LENGTH = 64;
/** Names Windows keeps for devices; none of them can be a folder. */
const DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/** A feature id is kebab-case, at most 64 characters: it names a folder. */
export const createFeatureId = (raw: string): FeatureId => {
  if (
    typeof raw !== "string" ||
    raw.length > FEATURE_ID_MAX_LENGTH ||
    !FEATURE_ID_PATTERN.test(raw) ||
    DEVICE_NAME_PATTERN.test(raw)
  ) {
    throw new FeatureIdValidationError(
      typeof raw === "string" ? raw : typeof raw,
    );
  }
  return raw as FeatureId;
};

export const featureIdValue = (id: FeatureId): string =>
  id as unknown as string;
