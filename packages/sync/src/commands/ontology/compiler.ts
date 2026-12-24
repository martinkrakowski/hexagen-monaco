/**
 * The part of `@hexagen/ontology` the CLI uses. Load it with
 * `await import("./compiler.js")`, never statically: a project without an
 * `ontology` key in its manifest must not pay for it at start.
 */
import { types } from "node:util";
import {
  createPostgresTargetEmitter,
  emitOntologyFromDisk,
  ok,
  planPostgresRlsPolicies,
  renderPostgresRlsStatements,
  type OntologyCodecError,
  type PostgresRlsTable,
  type Result,
} from "@hexagen/ontology";

export {
  checkOntologyDiskDrift,
  emitOntologyFromDisk,
  isGeneratedOntologyFile,
  MAX_ONTOLOGY_SOURCE_BYTES,
  planOntologyFileChange,
  type OntologyFileChange,
} from "@hexagen/ontology";

export interface OntologyPushSources {
  /** The text of `schema.ts` and of `verify.ts`. */
  readonly schema: string;
  readonly verify: string;
  /** Every table of the schema with the names of its policies. */
  readonly tables: ReadonlyMap<string, readonly string[]>;
  /** The statements of `rls.sql`, without its transaction. */
  readonly policies: readonly string[];
}

/** What `ontology push` runs with, from the ontology source. */
export async function planOntologyPush(
  ontologyPath: string,
  knownBoundedContexts: ReadonlySet<string>,
  parse: (text: string) => unknown,
): Promise<Result<OntologyPushSources, OntologyCodecError>> {
  let rls: readonly PostgresRlsTable[] = [];
  const emitted = await emitOntologyFromDisk({
    ontologyPath,
    knownBoundedContexts,
    parse,
    emitters: [
      createPostgresTargetEmitter({ isProxy: types.isProxy }),
      // Takes the policy plan from the same decoded document.
      {
        targetId: "push-policies",
        emit: (doc) => {
          const plan = planPostgresRlsPolicies(doc, { isProxy: types.isProxy });
          if (!plan.success) return plan;
          rls = plan.value;
          return ok([]);
        },
      },
    ],
  });
  if (!emitted.success) return emitted;
  const text = (name: string) =>
    emitted.value.find((file) => file.path === name)!.content;
  return ok({
    schema: text("schema.ts"),
    verify: text("verify.ts"),
    tables: new Map(
      rls.map((table) => [
        table.tableId,
        table.policies.map((policy) => policy.name),
      ]),
    ),
    policies: renderPostgresRlsStatements(rls),
  });
}
