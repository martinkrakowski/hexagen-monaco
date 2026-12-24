// packages/ontology/src/adapters/node/change.ts
//
// What changes between two versions of an ontology source, from their texts.
// Both are decoded and validated here; the change itself comes from
// `planOntologyChange` and `diffOntologyMigrations`. Reads and writes nothing.

import { types } from "node:util";
import {
  err,
  ok,
  type OntologyCodecError,
  type OntologyDocument,
  type Result,
  type Validated,
} from "../../core/OntologyAst.js";
import { decodeOntologySource } from "../../core/OntologyCodec.js";
import {
  destructiveAllowances,
  planOntologyChange,
  serializeOntologyChangePlan,
  type OntologyChangePlanReport,
} from "../../core/OntologyChangePlan.js";
import {
  describeLinkColumns,
  diffOntologyMigrations,
  listIdentityKeyChanges,
  type OntologyIdentityKeyChange,
  type OntologyLinkColumns,
  type OntologyMigrationChange,
} from "../../core/OntologyMigration.js";
import { planPostgresRlsPolicies } from "../../core/PostgresRlsPolicies.js";
import { defaultEmitters } from "./drift.js";
import { findKeptColumns, type OntologyKeptColumns } from "./kept-columns.js";

export interface OntologyFileVersion {
  readonly text: string;
  /** The contexts declared by the manifest that goes with this version. */
  readonly knownBoundedContexts: ReadonlySet<string>;
}

export interface OntologyFileChangeInput {
  readonly before: OntologyFileVersion;
  readonly after: OntologyFileVersion;
  readonly parse: (text: string) => unknown;
  /** Clock for the time budget of the change plan. */
  readonly now?: () => number;
}

export interface OntologyFileChangeLink extends OntologyLinkColumns {
  readonly kind: "added" | "removed";
  /** Its columns go on a table that the older version already has. */
  readonly onExistingTable: boolean;
  /** The table itself leaves the schema: its holder or its junction table. */
  readonly tableGoes: boolean;
}

export interface OntologyFileChange {
  /** As `planOntologyChange` returns it, also for what `kept` names. */
  readonly report: OntologyChangePlanReport;
  /** `serializeOntologyChangePlan` of the report. */
  readonly json: string;
  /**
   * The changes of the migration between the versions, without those that
   * `kept` stands for; no SQL.
   */
  readonly changes: readonly OntologyMigrationChange[];
  /**
   * The links that are added or removed, with their columns and keys, without
   * those that `kept` names.
   */
  readonly links: readonly OntologyFileChangeLink[];
  readonly identityKeys: readonly OntologyIdentityKeyChange[];
  /**
   * Renamed links and swaps of a property and a link: a database updated by
   * `ontology push` keeps their column and its values. The migration SQL does
   * drop it, or its junction table, and `report` marks it as destructive.
   */
  readonly kept: readonly OntologyKeptColumns[];
  /**
   * `table.policy` of each policy that both versions define alike. The report
   * names policies by entity and link, so a rename or a new spelling can list
   * one of these as removed and added.
   */
  readonly unchangedPolicies: readonly string[];
  /** `table.field` of each enum property of a removed entity. */
  readonly removedTableEnums: readonly string[];
  /** The paths that the emitters of `emitOntologyFromDisk` write. */
  readonly generatedFiles: readonly string[];
}

export interface OntologyFileChangeError {
  /** The version that did not decode, or `plan` for the change itself. */
  readonly stage: "before" | "after" | "plan";
  readonly error: OntologyCodecError;
}

/** Never throws; every refusal of the engine is returned as it is. */
export function planOntologyFileChange(
  input: OntologyFileChangeInput,
): Result<OntologyFileChange, OntologyFileChangeError> {
  const isProxy = types.isProxy;
  const decode = (version: OntologyFileVersion) =>
    decodeOntologySource(version.text, {
      parse: input.parse,
      knownBoundedContexts: version.knownBoundedContexts,
      isProxy,
    });
  const before = decode(input.before);
  if (!before.success) return err({ stage: "before", error: before.error });
  const after = decode(input.after);
  if (!after.success) return err({ stage: "after", error: after.error });

  const refused = (error: OntologyCodecError) =>
    err({ stage: "plan" as const, error });
  const report = planOntologyChange(before.value, after.value, {
    isProxy,
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  if (!report.success) return refused(report.error);
  // Allows removals only so that they can be listed; the SQL is dropped here.
  const migration = diffOntologyMigrations(before.value, after.value, {
    isProxy,
    allowDestructive: destructiveAllowances(
      before.value.value,
      after.value.value,
    ),
  });
  if (!migration.success) return refused(migration.error);

  const linkOf = (doc: Validated<OntologyDocument>, name: string) =>
    doc.value.links.find((link) => link.name === name)!;
  const tablesOf = (kind: OntologyMigrationChange["kind"]) =>
    new Set(
      migration.value.changes.flatMap((change) =>
        change.kind === kind ? [change.tableId] : [],
      ),
    );
  const newTables = tablesOf("add_entity");
  const goneTables = tablesOf("drop_entity");
  const described = (
    kind: "added" | "removed",
    doc: Validated<OntologyDocument>,
    name: string,
  ): OntologyFileChangeLink => {
    const link = linkOf(doc, name);
    const columns = describeLinkColumns(link);
    // A many-to-many link has a table of its own.
    const own = link.cardinality === "many_to_many";
    const onExistingTable = !own && !newTables.has(columns.tableId);
    const tableGoes =
      kind === "removed" && (own || goneTables.has(columns.tableId));
    return { kind, onExistingTable, tableGoes, ...columns };
  };
  const links = migration.value.changes.flatMap(
    (change): OntologyFileChangeLink[] => {
      if (change.kind === "add_link") {
        return [described("added", after.value, change.entity)];
      }
      if (change.kind === "drop_link") {
        return [described("removed", before.value, change.entity)];
      }
      return [];
    },
  );
  const { kept, covered } = findKeptColumns(
    before.value.value,
    after.value.value,
    migration.value.changes,
    links,
  );
  const changes = migration.value.changes.filter((c) => !covered.has(c));
  const json = serializeOntologyChangePlan(report.value, { isProxy });
  if (!json.success) return refused(json.error);
  const definitions: Map<string, string>[] = [];
  for (const doc of [before.value, after.value]) {
    const planned = planPostgresRlsPolicies(doc, { isProxy });
    if (!planned.success) return refused(planned.error);
    definitions.push(
      new Map(
        planned.value.flatMap(({ tableId, policies }) =>
          policies.map(
            (p) => [`${tableId}.${p.name}`, JSON.stringify(p)] as const,
          ),
        ),
      ),
    );
  }
  const [was, is] = definitions;
  const generated = new Set<string>();
  for (const emitter of defaultEmitters()) {
    for (const doc of [before.value, after.value]) {
      const files = emitter.emit(doc);
      if (!files.success) return refused(files.error);
      for (const file of files.value) generated.add(file.path);
    }
  }

  return ok({
    report: report.value,
    json: json.value,
    changes,
    links: links.filter((link) =>
      changes.some((c) => c.entity === link.link && c.kind.endsWith("_link")),
    ),
    kept,
    unchangedPolicies: [...was!.keys()].filter(
      (key) => was!.get(key) === is!.get(key),
    ),
    removedTableEnums: changes.flatMap((change) =>
      change.kind === "drop_entity"
        ? Object.entries(
            before.value.value.entities.find((e) => e.name === change.entity)!
              .properties,
          ).flatMap(([field, property]) =>
            property.type === "enum" ? [`${change.tableId}.${field}`] : [],
          )
        : [],
    ),
    generatedFiles: [...generated],
    identityKeys: listIdentityKeyChanges(before.value.value, after.value.value),
  });
}
