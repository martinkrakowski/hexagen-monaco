export type {
  IsProxyDetector,
  OntologyAccess,
  OntologyCardinality,
  OntologyCertificationStatus,
  OntologyClaimMapping,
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
} from "./core/OntologyAst.js";
export { err, ok, OntologyCodecError } from "./core/OntologyAst.js";
export type { OntologyCodecErrorCode } from "./core/OntologyAst.js";
export {
  compareCodePoint,
  decodeOntology,
  decodeOntologySource,
  hasOwnDataProperty,
  isCardinalityConsistent,
  isOperatorCompatible,
  isValueCompatible,
  MAX_ACTIONS,
  MAX_ALLOWED_ROLES,
  MAX_ENTITIES,
  MAX_ENUM_VALUES,
  MAX_FIELDS_PER_ENTITY,
  MAX_GROUPS_PER_ROLE,
  MAX_IDENTITY_KEYS,
  MAX_INVARIANTS,
  MAX_LINKS,
  MAX_OBJECT_FIELDS,
  MAX_ONTOLOGY_SOURCE_BYTES,
  MAX_PROVENANCE,
  MAX_ROLES,
  MAX_SERIALIZE_DEPTH,
  MAX_SERIALIZE_NODES,
  MAX_STRING_LENGTH,
  MAX_TOTAL_NODES,
  normalizeOntologyAst,
  readBoundedString,
  readDenseArray,
  readFiniteNumber,
  readIdentifier,
  readOwnDataProperty,
  readPlainObject,
  safeEcho,
  serializeOntologyAst,
  type OntologyDecodeOptions,
  type OntologySourceDecodeOptions,
  type PlainObjectRead,
} from "./core/OntologyCodec.js";
export type {
  EmittedFile,
  TargetEmitterPort,
} from "./core/TargetEmitterPort.js";
export {
  PostgresTargetEmitter,
  createPostgresTargetEmitter,
  type PostgresTargetEmitterOptions,
} from "./core/PostgresTargetEmitter.js";
export type {
  OntologyPreview,
  OntologyPreviewSummary,
} from "./core/OntologyPreview.js";
export {
  compilePostgresRlsPolicies,
  DEFAULT_ROLE_CLAIM,
  DEFAULT_TENANT_CLAIM,
  type PostgresRlsPoliciesOptions,
  planPostgresRlsPolicies,
  renderPostgresRlsStatements,
  type PostgresRlsTable,
} from "./core/PostgresRlsPolicies.js";
export { buildOntologyPreview } from "./core/OntologyPreview.js";
export {
  demoteChangedCertifiedElements,
  effectiveCertificationStatus,
} from "./core/OntologyCertification.js";
export type {
  OntologyDriftEntry,
  OntologyDriftKind,
  OntologyDriftReport,
} from "./core/OntologyDrift.js";
export { checkOntologyDrift } from "./core/OntologyDrift.js";
export {
  emitOntologyFiles,
  isGeneratedOntologyFile,
  ONTOLOGY_GENERATED_MARKER,
} from "./core/OntologyEmission.js";
export type {
  OntologyDiskFileRead,
  OntologyFileReader,
} from "./core/OntologyDrift.js";
export {
  checkAnswerability,
  MAX_ANSWERABILITY_REFS,
  type AnswerabilityCounts,
  type AnswerabilityEntry,
  type AnswerabilityQuery,
  type AnswerabilityRef,
  type AnswerabilityRefKind,
  type AnswerabilityRefStatus,
  type AnswerabilityReport,
  type AnswerabilitySummaryStatus,
} from "./core/OntologyAnswerability.js";
export {
  checkOntologyDiskDrift,
  decodeOntologyFromNode,
  emitOntologyFromDisk,
  planOntologyFileChange,
  type OntologyDiskDriftOptions,
  type OntologyDiskEmitOptions,
  type OntologyFileChange,
  type OntologyFileChangeError,
  type OntologyFileChangeInput,
  type OntologyFileChangeLink,
  type OntologyFileVersion,
  type OntologyKeptColumns,
} from "./adapters/node/index.js";
export {
  compileWorkOrders,
  encodeBriefDataValue,
  serializeBriefJson,
  type CompileWorkOrdersOptions,
  type WorkOrderBrief,
  type WorkOrderKind,
} from "./core/WorkOrderTarget.js";
export {
  compileMcpReadTools,
  createMcpReadToolEmitter,
  deterministicPrettyJson,
  McpReadToolEmitter,
  type McpReadToolDescriptor,
  type McpReadToolInputSchema,
  type McpReadToolPropertySchema,
  type McpReadToolTargetOptions,
} from "./core/McpReadToolTarget.js";
export {
  DISCOVERY_DATA_ONLY_NOTICE,
  decodeSchemaSnapshot,
  proposeLinks,
  serializeLinkProposalReview,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_COLUMNS_PER_TABLE,
  MAX_DISCOVERY_TABLES,
  MAX_EVIDENCE_PER_PROPOSAL,
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
} from "./core/LinkProposals.js";
export type {
  DestructiveAllowance,
  OntologyMigrationChange,
  OntologyMigrationChangeKind,
  OntologyMigrationOptions,
  OntologyMigrationPlan,
} from "./core/OntologyMigration.js";
export {
  diffOntologyMigrations,
  sqlStringLiteral,
} from "./core/OntologyMigration.js";
export type {
  LinkEvidenceKind,
  LinkProposal,
  LinkProposalEvidence,
  LinkProposalJoin,
  LinkProposalProvenance,
  LinkProposalReviewDocument,
  LinkProposalStatus,
  ProposeLinksOptions,
  SchemaColumn,
  SchemaForeignKey,
  SchemaSnapshot,
  SchemaSnapshotDecodeOptions,
  SchemaTable,
} from "./core/LinkProposals.js";
export {
  compileMcpKineticTools,
  createMcpKineticToolEmitter,
  deterministicKineticToolJson,
  McpKineticToolEmitter,
  type McpKineticApprovalGate,
  type McpKineticToolDescriptor,
  type McpKineticToolInputSchema,
  type McpKineticToolInvariant,
  type McpKineticToolTargetOptions,
} from "./core/McpKineticToolTarget.js";
export {
  compileMcpTools,
  createMcpToolEmitter,
  McpToolEmitter,
  type McpToolProfile,
  type McpToolTargetOptions,
} from "./core/McpToolTarget.js";
export {
  detectSourceChanges,
  serializeSourceChangeReport,
  MAX_SOURCE_CHANGES,
  MAX_SOURCE_DIFF_BUDGET_MS,
} from "./core/SourceChangeDetection.js";
export type {
  SourceChangeKind,
  SourceSchemaChange,
  ProvenanceMatchKind,
  AffectedOntologyEntity,
  AffectedOntologyLink,
  AffectedOntologyAction,
  SourceChangeReport,
  SourceChangeDetectionOptions,
  SerializeSourceChangeReportOptions,
} from "./core/SourceChangeDetection.js";
export {
  proposeEntities,
  serializeEntityProposalReview,
  mapColumnTypeToOntologyType,
  readSnapshotInput,
  runDiscoveryCommandPort,
} from "./core/EntityProposals.js";
export type {
  EntityProposal,
  EntityProposalEvidence,
  EntityProposalEvidenceKind,
  EntityProposalProvenance,
  EntityProposalProperty,
  EntityProposalReviewDocument,
  EntityProposalStatus,
  ProposeEntitiesOptions,
  DiscoveryCommandRunner,
} from "./core/EntityProposals.js";
export {
  decodeTestEvidenceBundle,
  proposeRulesFromTests,
  serializeTestRuleProposalReview,
  MAX_ASSERTIONS_PER_TEST,
  MAX_RULE_PROPOSALS,
  MAX_TEST_RECORDS,
  MAX_TEST_STRING_LENGTH,
} from "./core/TestEvidenceProposals.js";
export type {
  ProposeRulesFromTestsOptions,
  TestEvidenceBundle,
  TestEvidenceDecodeOptions,
  TestEvidenceRecord,
  TestRuleEvidence,
  TestRuleProposal,
  TestRuleProposalReviewDocument,
  TestRuleProvenance,
  TestRuleStatus,
  TestRuleTargetKind,
} from "./core/TestEvidenceProposals.js";
export {
  checkSampleShapes,
  deriveOntologyShapes,
  serializeSampleShapeReport,
  MAX_RECORDS_PER_FILE,
  MAX_SHAPE_VIOLATIONS,
} from "./core/SampleShapeCheck.js";
export type {
  CheckSampleShapesOptions,
  DeriveShapesOptions,
  EntityShape,
  EntityShapeCheckSummary,
  LinkTargetShape,
  OntologyShapeSet,
  PropertyShape,
  SampleShapeReport,
  SerializeSampleShapeReportOptions,
  ShapeViolationKind,
  ShapeViolationSummary,
} from "./core/SampleShapeCheck.js";
export {
  issueCertificate,
  verifyCertificate,
  serializeCertificate,
  serializeCertificateVerification,
  MAX_CERTIFICATE_CHECKS,
  MAX_CERTIFICATE_BUDGET_MS,
  MAX_DIGEST_LENGTH,
} from "./core/CertificationCertificate.js";
export type {
  CertificationCertificate,
  CertificateCheckName,
  CertificateCheckRecord,
  CertificateElementKind,
  CertificateElementRef,
  CertificateOptions,
  CertificateVerificationCheckResult,
  CertificateVerificationReport,
  CertificateVerificationStatus,
  DigestFn,
} from "./core/CertificationCertificate.js";
export {
  MAX_DISCOVERY_FILES,
  MAX_DISCOVERY_SOURCE_BYTES,
  parseSqlDdl,
  parseSqlDdlToSchemaSnapshot,
  readParseSqlDdlOptions,
  SQL_DDL_OMISSION_KINDS,
  utf8ByteLengthBounded,
  type ParseSqlDdlOptions,
  type SqlDdlOmission,
  type SqlDdlOmissionKind,
  type SqlDdlReading,
} from "./core/SqlDdlReader.js";
export {
  readSqlDdlFromNode,
  readSqlDdlSnapshotFromNode,
  type ReadSqlDdlSnapshotOptions,
} from "./adapters/node/index.js";
export {
  extractStoredProcedureProposals,
  serializeStoredProcedureProposalReview,
  MAX_NESTING_DEPTH,
  MAX_ROUTINE_PARAMS,
  MAX_TOUCHED_TABLES,
  readExtractStoredProcedureOptions,
  type ExtractStoredProcedureOptions,
  type StoredProcedureParameter,
  type StoredProcedureProposal,
  type StoredProcedureReviewDocument,
} from "./core/StoredProcedureExtractor.js";
export {
  readStoredProcedureProposalsFromNode,
  type ReadStoredProcedureProposalsOptions,
} from "./adapters/node/index.js";
export type {
  ArtefactBlastEntry,
  CertifiedElementBlastEntry,
  ChangeConsequence,
  ChangeConsequenceKind,
  KineticActionBlastEntry,
  McpToolBlastEntry,
  OntologyChangeKind,
  OntologyChangePlanOptions,
  OntologyChangePlanReport,
  RlsPolicyBlastEntry,
  SerializeOntologyChangePlanOptions,
} from "./core/OntologyChangePlan.js";
export {
  MAX_CHANGE_PLAN_BUDGET_MS,
  planOntologyChange,
  serializeOntologyChangePlan,
} from "./core/OntologyChangePlan.js";
export {
  MAX_POLICY_EXPR_BYTES,
  MAX_READ_DEPTH,
  MAX_SUPABASE_AUTH_TABLES,
  MAX_SUPABASE_BUCKETS,
  MAX_SUPABASE_POLICIES,
  readSupabaseSource,
  serializeSupabaseSourceReview,
} from "./core/SupabaseSourceReader.js";
export type {
  ReadSupabaseSourceOptions,
  SupabaseCatalogColumnRow,
  SupabasePolicyRow,
  SupabaseProposalReviewDocument,
  SupabaseSourceInput,
  SupabaseSourceReadResult,
  SupabaseStorageBucketRow,
  SupabaseTenancyAccessProposal,
  SupabaseTenancyEvidenceKind,
} from "./core/SupabaseSourceReader.js";
export type {
  AgentAccessIntrospectionOptions,
  OperatorSkillAction,
  OperatorSkillEntity,
  OperatorSkillExport,
  OperatorSkillRole,
  WhoamiAccessIdentityInput,
  WhoamiAccessInputSchema,
  WhoamiAccessResult,
  WhoamiAccessToolDescriptor,
} from "./core/AgentAccessIntrospection.js";
export {
  AgentAccessIntrospectionEmitter,
  compileAgentAccessIntrospection,
  compileOperatorSkillExport,
  compileWhoamiAccessTool,
  createAgentAccessIntrospectionEmitter,
  formatOperatorSkillMarkdown,
  resolveWhoamiAccess,
  validateIntrospectionOptions,
} from "./core/AgentAccessIntrospection.js";
export type {
  EngagementEnvValidationInput,
  EngagementEnvValidationOptions,
  EngagementEnvValidationReport,
} from "./core/EngagementEnvValidator.js";
export {
  CREDENTIAL_PATTERNS,
  ENGAGEMENT_SECRET_VARIABLES,
  MAX_ENGAGEMENT_FILE_BYTES,
  MAX_ENGAGEMENT_FILES,
  serializeEngagementValidationReport,
  validateEngagementEnv,
} from "./core/EngagementEnvValidator.js";
export type {
  BlastRadiusAuditEntry,
  BlastRadiusAuditLogPort,
  BlastRadiusBlockEntry,
  BlastRadiusBlockKind,
  BlastRadiusOverride,
  BlastRadiusPolicyOptions,
  BlastRadiusReportedEntry,
  BlastRadiusVerdict,
  BlastRadiusVerdictStatus,
  ExtractorCoverageStatus,
  SerializeBlastRadiusVerdictOptions,
} from "./core/BlastRadiusPolicy.js";
export {
  evaluateBlastRadiusPolicy,
  MAX_COVERAGE_ENTRIES,
  MAX_OVERRIDES,
  MAX_POLICY_BUDGET_MS,
  serializeBlastRadiusVerdict,
} from "./core/BlastRadiusPolicy.js";
export type {
  ProposalBranchDescriptor,
  ProposalBranchOptions,
  ProposalBranchTablePlan,
  ProposalCell,
  ProposalColumnChange,
  ProposalRowChange,
  ProposalRowDiff,
  ProposalRowDiffEntry,
} from "./core/ProposalBranch.js";
export {
  compileProposalBranch,
  diffProposalRows,
  MAX_BRANCH_BUDGET_MS,
  MAX_BRANCH_COLUMNS,
  MAX_BRANCH_ROWS,
  serializeProposalBranchDescriptor,
  serializeProposalRowDiff,
} from "./core/ProposalBranch.js";
export {
  buildHandoverPack,
  verifyHandoverRestore,
  serializeHandoverPack,
  serializeHandoverRestoreReport,
  MAX_HANDOVER_FILES,
  MAX_HANDOVER_CERTIFICATES,
  MAX_RUNBOOK_BYTES,
  MAX_HANDOVER_BUDGET_MS,
  MAX_HANDOVER_CONTENT_BYTES,
} from "./core/HandoverPack.js";
export type {
  HandoverFileEntry,
  HandoverPack,
  RestoredFileDigest,
  RestoreCheckPort,
  HandoverRestoreMismatch,
  HandoverRestoreReport,
  BuildHandoverPackOptions,
  VerifyHandoverRestoreOptions,
  SerializeHandoverOptions,
} from "./core/HandoverPack.js";
export {
  applyOntologyDeploy,
  MAX_DEPLOY_BUDGET_MS,
  MAX_DEPLOY_STEPS,
  MAX_JOURNAL_ENTRIES,
  MAX_STEP_CONTENT_BYTES,
  MAX_STEP_DECODE_NODES,
  planOntologyDeploy,
  rollbackOntologyDeploy,
  serializeOntologyDeployPlan,
} from "./core/OntologyDeploy.js";
export type {
  DeployJournalEntry,
  DeployJournalPort,
  DeployJournalStatus,
  DeployStepExecutorPort,
  OntologyDeployApplyOptions,
  OntologyDeployApplyReport,
  OntologyDeployPlan,
  OntologyDeployPlanOptions,
  OntologyDeployRollbackOptions,
  OntologyDeployRollbackReport,
  OntologyDeployStep,
  OntologyDeployStepKind,
  SerializeOntologyDeployPlanOptions,
} from "./core/OntologyDeploy.js";
