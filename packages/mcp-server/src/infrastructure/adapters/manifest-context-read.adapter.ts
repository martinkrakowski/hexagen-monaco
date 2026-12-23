import type { Result } from "@hexagen/shared";
import type { ManifestContextReadPort } from "../../application/ports/out/manifest-context-read.port.js";
import { readManifestDocument } from "./manifest-io.js";

export class ManifestContextReadAdapter implements ManifestContextReadPort {
  constructor(private readonly workspaceRoot: string) {}

  async listContextNames(): Promise<Result<string[]>> {
    try {
      const manifest = await readManifestDocument(this.workspaceRoot);
      return {
        success: true,
        value: (manifest.bounded_contexts ?? []).map((ctx) => ctx.name),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }
}
