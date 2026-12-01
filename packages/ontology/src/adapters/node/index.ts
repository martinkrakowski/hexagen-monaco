// packages/ontology/src/adapters/node/index.ts
//
// Minimal Node infrastructure adapter: injects `util.types.isProxy` as the
// IsProxyDetector into the environment-agnostic core codec, so callers never
// import `node:*` themselves just to decode an ontology document.

import { types } from "node:util";
import {
  err,
  OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "../../core/OntologyAst.js";
import type { OntologyDecodeOptions } from "../../core/OntologyCodec.js";
import { decodeOntology } from "../../core/OntologyCodec.js";

/**
 * Decode untrusted ontology input from a Node host. Equivalent to
 * `decodeOntology(raw, { isProxy: util.types.isProxy, knownBoundedContexts })`,
 * with the caller's `options` read through own descriptors only: the bag is
 * never spread (a spread copies hostile keys and invokes getters) and an
 * accessor `knownBoundedContexts` is refused without invoking the getter.
 */
export function decodeOntologyFromNode(
  raw: unknown,
  options: Omit<OntologyDecodeOptions, "isProxy">,
): Result<Validated<OntologyDocument>> {
  let desc: PropertyDescriptor | undefined;
  try {
    desc =
      options === null || typeof options !== "object"
        ? undefined
        : Object.getOwnPropertyDescriptor(options, "knownBoundedContexts");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "decodeOntologyFromNode.options",
        "reflection threw while reading the options bag",
      ),
    );
  }
  if (desc === undefined) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "decodeOntologyFromNode.options",
        'options must carry an own "knownBoundedContexts" property',
      ),
    );
  }
  if ("get" in desc || "set" in desc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "decodeOntologyFromNode.options",
        'field "knownBoundedContexts" of decodeOntologyFromNode.options is an accessor (getters are never invoked)',
      ),
    );
  }
  return decodeOntology(raw, {
    isProxy: types.isProxy,
    knownBoundedContexts: desc.value,
  });
}

export {
  checkOntologyDiskDrift,
  type OntologyDiskDriftOptions,
} from "./drift.js";
export {
  readSqlDdlSnapshotFromNode,
  type ReadSqlDdlSnapshotOptions,
} from "./sqlDdl.js";
