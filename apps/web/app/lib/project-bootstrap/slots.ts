// Server only. How many manifest bootstraps run at the same time.

const DEFAULT_MAX_BOOTSTRAPS = 2;

export const BOOTSTRAP_BUSY_MESSAGE =
  "The server is already creating as many manifests as it will at once. Nothing was counted against your daily limit. Please try again in a moment.";
export const BOOTSTRAP_BUSY_RETRY_SECONDS = 30;

/** On `globalThis`, so every copy of this module shares one number. */
const RUNNING = Symbol.for("hexagen.web.runningBootstraps");
const shared = globalThis as typeof globalThis & { [RUNNING]?: number };

/** A missing or unusable setting never means "no limit". */
function maxBootstraps(): number {
  const raw = process.env.BOOTSTRAP_MAX_CONCURRENT?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(value) && value >= 1
    ? value
    : DEFAULT_MAX_BOOTSTRAPS;
}

export function bootstrapSlotAvailable(): boolean {
  return (shared[RUNNING] ?? 0) < maxBootstraps();
}

/** Takes a slot and returns its release, or `null`. No waiting, no queue. */
export function acquireBootstrapSlot(): (() => void) | null {
  if (!bootstrapSlotAvailable()) return null;
  shared[RUNNING] = (shared[RUNNING] ?? 0) + 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    shared[RUNNING] = (shared[RUNNING] ?? 1) - 1;
  };
}
