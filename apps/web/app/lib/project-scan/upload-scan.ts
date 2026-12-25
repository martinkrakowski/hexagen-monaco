/** Env var name for the upload scan switch. Default OFF. */
export const UPLOAD_SCAN_ENV_VAR = "BROWNFIELD_UPLOAD_SCAN";

/** The only values that switch the feature on; anything else leaves it off. */
const ENABLING_VALUES: ReadonlySet<string> = new Set(["1", "true"]);

export function isUploadScanEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[UPLOAD_SCAN_ENV_VAR];
  if (typeof raw !== "string") return false;
  return ENABLING_VALUES.has(raw.trim().toLowerCase());
}
