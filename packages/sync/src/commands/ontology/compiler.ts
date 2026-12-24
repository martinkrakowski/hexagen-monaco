/**
 * The part of `@hexagen/ontology` the CLI uses. Load it with
 * `await import("./compiler.js")`, never statically: a project without an
 * `ontology` key in its manifest must not pay for it at start.
 */
export {
  checkOntologyDiskDrift,
  emitOntologyFromDisk,
  isGeneratedOntologyFile,
} from "@hexagen/ontology";
