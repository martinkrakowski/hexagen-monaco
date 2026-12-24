// Server only. Interim limit until scans run in their own worker (ADR-0074).

const DEFAULT_MAX_SCANS = 2;

export const SCAN_BUSY_MESSAGE =
  "The server is already running as many scans as it can. Nothing was counted against your daily limit. Please try again in a minute.";
export const SCAN_BUSY_RETRY_SECONDS = 60;

/** On `globalThis`: the two scan routes are built apart and share one number. */
const RUNNING = Symbol.for("hexagen.web.runningScans");
const shared = globalThis as typeof globalThis & { [RUNNING]?: number };

/** A missing or unusable setting never means "no limit". */
function maxScans(): number {
  const raw = process.env.SCAN_MAX_CONCURRENT?.trim() ?? "";
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(value) && value >= 1 ? value : DEFAULT_MAX_SCANS;
}

export function scanSlotAvailable(): boolean {
  return (shared[RUNNING] ?? 0) < maxScans();
}

/** Takes a slot and returns its release, or `null`. No waiting, no queue. */
export function acquireScanSlot(): (() => void) | null {
  if (!scanSlotAvailable()) return null;
  shared[RUNNING] = (shared[RUNNING] ?? 0) + 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    shared[RUNNING] = (shared[RUNNING] ?? 1) - 1;
  };
}
