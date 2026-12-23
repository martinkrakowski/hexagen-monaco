import type { ContextMappingEntry } from "../../../../domain/value-objects/pipeline-state";
import type { StructuredConfig } from "./types";
import { toEntryArray } from "./sanitize";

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
    // One event name is a list of one; any other non-list names no event.
    events: cm.events && (toEntryArray(cm.events) as string[]),
  }));
}

// ── Pre-defined port/adapter helpers (manifest-format import path) ──────────
