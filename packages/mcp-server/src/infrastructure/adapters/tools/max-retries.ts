/** Retries a caller may ask for, per model step. The default is 2. */
const MAX_RETRIES_CAP = 5;

export const maxRetriesProperty = (scope = "") => ({
  type: "integer",
  minimum: 0,
  maximum: MAX_RETRIES_CAP,
  description: `Maximum retry attempts${scope} (default: 2, at most ${MAX_RETRIES_CAP})`,
});

/** The reply to a `max_retries` outside the range; none for a usable or absent one. */
export function refuseMaxRetries(value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_RETRIES_CAP
  ) {
    return undefined;
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `max_retries must be an integer between 0 and ${MAX_RETRIES_CAP}`,
      },
    ],
  };
}
