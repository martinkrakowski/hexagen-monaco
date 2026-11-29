// packages/ontology/src/core/index.ts
//
// Environment-agnostic core barrel. ZERO `node:*` imports — this entry is
// safe for browser / Next.js bundles via the `@hexagen/ontology/core`
// subpath export.

export * from "./OntologyAst.js";
export * from "./OntologyCodec.js";
export * from "./TargetEmitterPort.js";
export * from "./OntologyPreview.js";
export * from "./OntologyDrift.js";
export * from "./OntologyCertification.js";
export * from "./OntologyAnswerability.js";
export * from "./McpReadToolTarget.js";
export * from "./PostgresRlsPolicies.js";
export * from "./LinkProposals.js";
export * from "./McpKineticToolTarget.js";
export * from "./OntologyMigration.js";
export * from "./SourceChangeDetection.js";
export * from "./WorkOrderTarget.js";
export * from "./EntityProposals.js";
