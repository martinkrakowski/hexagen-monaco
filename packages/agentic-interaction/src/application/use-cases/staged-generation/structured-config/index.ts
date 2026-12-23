// Hand-written on purpose (no @generated marker, so sync keeps it): a generated
// barrel would also publish the helpers the parts share among themselves. It
// lists what the use case file re-exports from this folder, and nothing else.

export type {
  StructuredConfigGenerationCallbacks,
  StructuredConfigContext,
  StructuredConfig,
} from "./types.js";
export { parseStructuredConfig } from "./parse.js";
export {
  StructuredConfigContextLimitError,
  StructuredConfigShapeError,
} from "./shape.js";
export { MAX_STRUCTURED_CONFIG_CHARS } from "./limits.js";
export { normalizeDialect } from "./dialect.js";
export { buildNormalizedPromptFromConfig } from "./normalized-prompt.js";
export { buildDomainAnalysisFromConfig } from "./domain-analysis.js";
export {
  inferContextTypeWithConfidence,
  inferContextType,
  buildClassificationFromConfig,
} from "./classification.js";
export { buildContextMappingsFromConfig } from "./context-mappings.js";
export {
  inferInboundPortType,
  inferOutboundPortType,
  deriveOutboundPortsFromConfig,
} from "./port-inference.js";
export {
  coercePortName,
  collectMalformedManifestEntries,
  sanitizeBannedContextNames,
} from "./sanitize.js";
export {
  detectSharedPortOwnership,
  buildPreDefinedPortMap,
  buildPreDefinedAdapterBindings,
} from "./pre-defined-maps.js";
export type { ManifestRepairSummary } from "./repair-gate.js";
export {
  evaluateRepairGate,
  stripReconstructionArtifacts,
} from "./repair-gate.js";
export { structuralManifestErrors } from "./structural-errors.js";
export { rekeyDomainAnalysisToManifest } from "./rekey.js";
