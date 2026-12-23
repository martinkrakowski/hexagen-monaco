import type { Result } from "@hexagen/shared";

/** Reads which bounded contexts the manifest already declares. */
export interface ManifestContextReadPort {
  listContextNames(): Promise<Result<string[]>>;
}
