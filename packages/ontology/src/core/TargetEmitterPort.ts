// packages/ontology/src/core/TargetEmitterPort.ts
//
// Port consumed by target emitters (PostgreSQL first; browser preview and
// migration emitters follow in later lanes). An emitter turns a VALIDATED
// ontology AST into a deterministic list of source files. Like the boundary
// codec, an emitter NEVER throws: every refusal is a typed
// `Result<..., OntologyCodecError>` — fail closed.

import type {
  OntologyCodecError,
  OntologyDocument,
  Result,
  Validated,
} from "./OntologyAst.js";

/** A single generated source file: its target-relative path and full text. */
export interface EmittedFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Target emitter port. Accepts ONLY a `Validated<OntologyDocument>` — never a
 * raw `OntologyDocument` — so untrusted input cannot bypass the boundary
 * codec. Implementations must be deterministic (byte-stable for a canonically
 * normalised AST) and must fail closed with `err(OntologyCodecError)`.
 */
export interface TargetEmitterPort {
  /** Stable identifier of the emission target (e.g. "postgres"). */
  readonly targetId: string;
  emit(
    doc: Validated<OntologyDocument>,
  ): Result<readonly EmittedFile[], OntologyCodecError>;
}
