import type { AssembledManifest } from "../../../../domain/value-objects/pipeline-state";
import type { StageTelemetry } from "../../../../domain/value-objects/stage-telemetry";

export interface StructuredConfigGenerationCallbacks {
  onProgress?: (stage: number, durationMs: number) => void;
  onError?: (stage: number, error: string, durationMs?: number) => void;
  onChunk?: (chunk: string) => void;
  /** Called at completion of each stage with full telemetry. See Phase P17. */
  onStageTelemetry?: (telemetry: StageTelemetry) => void;
  /** Fired once, between Stage-5 assembly and the Stage-6 LLM review, with the
   * freshly assembled manifest — lets a streaming route surface the manifest
   * to the client while validation is still running (Stage-6 Part B-lite).
   * The final result (and `done` frame) still carries the post-review /
   * Stage-7-repaired yaml, which supersedes this one. */
  onManifestReady?: (manifest: AssembledManifest) => void;
}

// ── Field-level types ──────────────────────────────────────────
export interface StructuredConfigField {
  name: string;
  type: string;
  key?: boolean;
  nullable?: boolean;
  private?: boolean;
  admin_only?: boolean;
  collection?: boolean;
  ref?: string;
  derived?: string;
}

export interface StructuredConfigAggregate {
  name: string;
  /** true = aggregate root; false or absent = child entity */
  root?: boolean;
  parent?: string;
  fields?: StructuredConfigField[];
}

interface StructuredConfigValueObject {
  name: string;
  underlying?: string;
  immutable?: boolean;
  generated?: boolean;
  rules?: string[];
  values?: string[];
  fields?: StructuredConfigField[];
  prefix?: string;
  pattern?: string;
}

export interface StructuredConfigUseCase {
  name: string;
  command?: string;
  actor?: string | string[];
}

interface StructuredConfigContextMapping {
  upstream: string;
  downstream: string;
  pattern?: string;
  mechanism?: string;
  notes?: string;
  shared?: string[];
  events?: string[];
  coupling?: string;
  // Rich "hexagonal" dialect aliases: `relationship` → pattern, `via` → mechanism.
  // Without these, two mappings between the same pair that differ only by `via`
  // (e.g. ContentOrchestration→AssetGeneration via two ports) collapse into
  // byte-identical `{ upstream, downstream }` duplicates in the manifest.
  relationship?: string;
  via?: string;
}

interface StructuredConfigEventBusSubscription {
  event: string;
  handler?: string;
  consumers?: string[];
}

export interface StructuredConfigApp {
  name: string;
  framework?: string;
  version?: string;
  role?: string;
  deployment?: string;
  responsibilities?: string[];
  ui?: { library?: string; styling?: string };
  auth?: string;
  schedule?: string;
}

export interface StructuredConfigContext {
  name: string;
  short?: string;
  responsibility?: string;
  description?: string;
  app?: string;
  aggregates?: StructuredConfigAggregate[];
  value_objects?: StructuredConfigValueObject[];
  events_published?: string[];
  events_consumed?: Array<{
    event: string;
    notify?: string;
    channels?: string[];
  }>;
  use_cases?: never;
  status_transitions?: Record<
    string,
    Array<{
      from: string;
      to: string;
      allowed: boolean;
      guard?: string;
      trigger?: string;
      terminal?: boolean;
    }>
  >;
  type?: string;
  /**
   * Architectural-zone dialect (e.g. `plane: shared-kernel`). Not a canonical
   * field — `normalizeDialect` maps a shared-kernel plane onto `type:
   * "shared-kernel"` (the field the validators read for the R02/R03/R09
   * exemptions). Other planes are advisory and left untouched.
   */
  plane?: string;
  /** Pre-defined hexagonal layers — present when importing a manifest-format spec. */
  layers?: {
    domain?: Record<string, unknown>;
    application?: {
      ports?: {
        in?: string[];
        out?: string[];
      };
      /** Sidecar from the manifest-dialect mapper: author port descriptions
       * (name → description) — used instead of a name-derived stub (R16). */
      port_descriptions?: Record<string, string>;
    };
    infrastructure?: {
      adapters?: string[];
      /** Sidecar from the manifest-dialect mapper: author-declared bindings
       * (adapter name → port) — preferred over `inferAdapterImplements`. */
      adapter_implements?: Record<string, string>;
    };
  };

  // ── Rich "hexagonal" import dialect ─────────────────────────────────────────
  // An alternate authoring shape (domain models nested under `domain_models`,
  // per-context `primary_use_cases`, object-form `domain_events`, and
  // driving/driven `ports`). `normalizeDialect` maps these onto the canonical
  // fields above, so the rest of the pipeline reads only the canonical shape.
  domain_models?: {
    // Explicit aggregate roots. When present, `entities` are treated as child
    // entities (root:false); when absent, each entity is treated as a root (the
    // original entities-only dialect). `attributes` may be a `{ name: type }` map
    // or a list of `{ name, type }` objects.
    aggregates?: Array<{ name: string; attributes?: unknown }>;
    entities?: Array<{ name: string; attributes?: unknown }>;
    value_objects?: Array<{
      name: string;
      type?: string;
      values?: string[];
      attributes?: unknown;
      description?: string;
    }>;
  };
  primary_use_cases?: Array<{ name: string; implements?: string }>;
  domain_events?: Array<{ name: string; payload?: Record<string, unknown> }>;
  ports?: {
    primary?: Array<{ name: string }>;
    driven?: Array<{ name: string }>;
    secondary_references?: string[];
  };
}

export interface StructuredConfig {
  /** Top-level project identifier. Maps to NormalizedPrompt.projectName. */
  project?: string;
  version?: string;
  organization?: string;
  apps?: StructuredConfigApp[];
  bounded_contexts: StructuredConfigContext[];
  /**
   * Use cases keyed by context name.
   * e.g. { "InvoicingBilling": [{ name: "CreateInvoice", actor: "admin" }] }
   */
  use_cases?: Record<string, StructuredConfigUseCase[]>;
  context_mappings?: StructuredConfigContextMapping[];
  event_bus?: {
    envelope?: Record<string, string>;
    subscriptions?: StructuredConfigEventBusSubscription[];
  };
}
