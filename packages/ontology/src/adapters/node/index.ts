// packages/ontology/src/adapters/node/index.ts
//
// Minimal Node infrastructure adapter: injects `util.types.isProxy` as the
// IsProxyDetector into the environment-agnostic core codec, so callers never
// import `node:*` themselves just to decode an ontology document.

import { types } from "node:util";
import {
  type OntologyDocument,
  type Result,
  type Validated,
} from "../../core/OntologyAst.js";
import type { OntologyDecodeOptions } from "../../core/OntologyCodec.js";
import {
  decodeOntology,
  validateDecodeOptions,
} from "../../core/OntologyCodec.js";

/**
 * Decode untrusted ontology input from a Node host. Equivalent to
 * `decodeOntology(raw, { isProxy: util.types.isProxy, knownBoundedContexts })`,
 * with the caller's `options` bag fully validated at this entry point before
 * the `knownBoundedContexts` value is extracted: the bag must be a plain
 * object (prototype read inside a trap-catching guard), own
 * prototype-polluting keys are refused, `knownBoundedContexts` is read
 * through its own data descriptor only (accessors are refused without
 * invoking the getter), and the value must be a non-null object whose `has`
 * is a function. Every refusal is a typed Result.
 */
export function decodeOntologyFromNode(
  raw: unknown,
  options: Omit<OntologyDecodeOptions, "isProxy">,
): Result<Validated<OntologyDocument>> {
  // `types.isProxy` is supplied OUT OF BAND as the trusted detector for the
  // pre-reflection gate, so a Proxy options bag is refused before
  // `Array.isArray`, the prototype read, or any descriptor read runs.
  const validated = validateDecodeOptions(
    options,
    "decodeOntologyFromNode.options",
    false,
    types.isProxy,
  );
  if (!validated.success) return validated;
  return decodeOntology(raw, {
    isProxy: types.isProxy,
    knownBoundedContexts: validated.value.knownBoundedContexts,
  });
}

export {
  checkOntologyDiskDrift,
  emitOntologyFromDisk,
  type OntologyDiskDriftOptions,
  type OntologyDiskEmitOptions,
} from "./drift.js";
export {
  planOntologyFileChange,
  type OntologyFileChange,
  type OntologyFileChangeError,
  type OntologyFileChangeInput,
  type OntologyFileChangeLink,
  type OntologyFileVersion,
} from "./change.js";
export { type OntologyKeptColumns } from "./kept-columns.js";
export {
  readSqlDdlFromNode,
  readSqlDdlSnapshotFromNode,
  type ReadSqlDdlSnapshotOptions,
} from "./sqlDdl.js";
export {
  readStoredProcedureProposalsFromNode,
  type ReadStoredProcedureProposalsOptions,
} from "./storedProcedures.js";
