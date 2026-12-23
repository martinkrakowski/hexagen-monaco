import type { ContextMappingEntry } from "../../../../domain/value-objects/pipeline-state";
import type { StructuredConfig } from "./types";

export function buildContextMappingsFromConfig(
  config: StructuredConfig,
): ContextMappingEntry[] {
  return (config.context_mappings ?? []).map((cm) => ({
    upstream: cm.upstream,
    downstream: cm.downstream,
    // Accept the dialect aliases so relationship/port detail survives (and keeps
    // same-pair mappings distinct instead of collapsing to duplicates).
    pattern: cm.pattern ?? cm.relationship,
    mechanism: cm.mechanism ?? cm.via,
    notes: cm.notes,
    events: cm.events,
  }));
}

// ── Pre-defined port/adapter helpers (manifest-format import path) ──────────
