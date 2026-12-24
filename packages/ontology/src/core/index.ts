// packages/ontology/src/core/index.ts
//
// Environment-agnostic core barrel. ZERO `node:*` imports — this entry is
// safe for browser / Next.js bundles via the `@hexagen/ontology/core`
// subpath export.

export type {
  IsProxyDetector,
  OntologyAccess,
  OntologyCardinality,
  OntologyCertificationStatus,
  OntologyClaimMapping,
  OntologyCodecErrorCode,
  OntologyDocument,
  OntologyEntity,
  OntologyInvariant,
  OntologyInvariantOp,
  OntologyInvariantScope,
  OntologyJoin,
  OntologyKineticAction,
  OntologyLink,
  OntologyProperty,
  OntologyPropertyType,
  OntologyStructuredProvenance,
  Result,
  Validated,
} from "./OntologyAst.js";
export { OntologyCodecError, err, isValidated, ok } from "./OntologyAst.js";
export * from "./OntologyCodec.js";
export * from "./TargetEmitterPort.js";
export * from "./OntologyPreview.js";
export * from "./OntologyDrift.js";
export * from "./OntologyEmission.js";
export * from "./OntologyCertification.js";
export * from "./OntologyAnswerability.js";
export * from "./McpReadToolTarget.js";
export * from "./PostgresRlsPolicies.js";
export * from "./LinkProposals.js";
export * from "./McpKineticToolTarget.js";
export * from "./OntologyMigration.js";
export * from "./SourceChangeDetection.js";
export * from "./WorkOrderTarget.js";
export * from "./SampleShapeCheck.js";
export * from "./EntityProposals.js";
export * from "./TestEvidenceProposals.js";
export * from "./McpToolTarget.js";
export * from "./CertificationCertificate.js";
export * from "./SqlDdlReader.js";
export * from "./StoredProcedureExtractor.js";
export * from "./OntologyChangePlan.js";
export * from "./SupabaseSourceReader.js";
export * from "./BlastRadiusPolicy.js";
export * from "./ProposalBranch.js";
export * from "./AgentAccessIntrospection.js";
export * from "./HandoverPack.js";
export * from "./OntologyDeploy.js";
