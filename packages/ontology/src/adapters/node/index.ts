// packages/ontology/src/adapters/node/index.ts
//
// Minimal Node infrastructure adapter: injects `util.types.isProxy` as the
// IsProxyDetector into the environment-agnostic core codec, so callers never
// import `node:*` themselves just to decode an ontology document.

import { types } from "node:util";
import type {
  OntologyDocument,
  Result,
  Validated,
} from "../../core/OntologyAst.js";
import type { OntologyDecodeOptions } from "../../core/OntologyCodec.js";
import { decodeOntology } from "../../core/OntologyCodec.js";

/**
 * Decode untrusted ontology input from a Node host. Equivalent to
 * `decodeOntology(raw, { ...options, isProxy: util.types.isProxy })`.
 */
export function decodeOntologyFromNode(
  raw: unknown,
  options: Omit<OntologyDecodeOptions, "isProxy">,
): Result<Validated<OntologyDocument>> {
  return decodeOntology(raw, { ...options, isProxy: types.isProxy });
}

export {
  checkOntologyDiskDrift,
  type OntologyDiskDriftOptions,
} from "./drift.js";
export {
  readSqlDdlSnapshotFromNode,
  type ReadSqlDdlSnapshotOptions,
} from "./sqlDdl.js";
export {
  readStoredProcedureProposalsFromNode,
  type ReadStoredProcedureProposalsOptions,
} from "./storedProcedures.js";
