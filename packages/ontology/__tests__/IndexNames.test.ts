// packages/ontology/__tests__/IndexNames.test.ts
//
// Unique index names: names of at most 63 bytes are written as they are;
// longer ones are shortened the same way by the emitter and the migration.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  createPostgresTargetEmitter,
  diffOntologyMigrations,
  planOntologyChange,
  type OntologyCardinality,
  type OntologyDocument,
  type OntologyLink,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

const isProxy = types.isProxy;

function entity(name: string, keys: string[] = []) {
  return {
    name,
    bounded_context: "intake",
    sensitivity_group: "general",
    identity_keys: keys,
    provenance: ["seed"],
    properties: Object.fromEntries(
      ["code", ...keys].map((key) => [key, { type: "string" as const }]),
    ),
  };
}

function link(
  name: string,
  from: string,
  to: string,
  cardinality: OntologyCardinality = "many_to_many",
): OntologyLink {
  return {
    name,
    from,
    to,
    cardinality,
    join: { from_field: "code", to_field: "code" },
  };
}

function doc(
  entities: ReturnType<typeof entity>[],
  links: OntologyLink[] = [],
): Validated<OntologyDocument> {
  return markValidated({
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities,
    links,
    kinetic_actions: [],
  });
}

const emit = (document: Validated<OntologyDocument>) =>
  createPostgresTargetEmitter({ isProxy }).emit(document);

function emittedIndexNames(document: Validated<OntologyDocument>): string[] {
  const result = emit(document);
  if (!result.success) throw result.error;
  const schema = result.value.find((file) => file.path === "schema.ts")!;
  return [...schema.content.matchAll(/uniqueIndex\("([^"]+)"\)/g)].map(
    (match) => match[1]!,
  );
}

const diff = (
  from: Validated<OntologyDocument>,
  to: Validated<OntologyDocument>,
  allowDestructive: { link: string }[] = [],
) => diffOntologyMigrations(from, to, { isProxy, allowDestructive });

function migrationSql(
  from: Validated<OntologyDocument>,
  to: Validated<OntologyDocument>,
  allowDestructive: { link: string }[] = [],
): string {
  const result = diff(from, to, allowDestructive);
  if (!result.success) throw result.error;
  return result.value.files[0]!.content;
}

const createdIndexNames = (sql: string): string[] =>
  [...sql.matchAll(/CREATE UNIQUE INDEX "([^"]+)"/g)].map((match) => match[1]!);

function errorCode(result: {
  success: boolean;
  error?: { code: string };
}): string | undefined {
  return result.success ? undefined : result.error?.code;
}

// A link between two entities whose index name is 93 bytes long.
const LONG_ENTITIES = [entity("PurchaseAgreement"), entity("DeliverySchedule")];
const LONG_LINK = link("COVERS", "PurchaseAgreement", "DeliverySchedule");
const LONG_PLAIN =
  "purchase_agreement_delivery_schedule_tenant_id_purchase_agreement_id_delivery_schedule_id_key";
const LONG_BOUNDED =
  "purchase_agreement_delivery_schedule_tenan_d12680a9d9e99cff_key";

// A self link gives an index name of 35 + 4 * table + link bytes.
const selfDoc = (linkName: string) =>
  doc([entity("Nodes")], [link(linkName, "Nodes", "Nodes")]);
const selfPlain = (linkName: string) =>
  `nodes_nodes_${linkName}_tenant_id_nodes_left_id_nodes_right_id_key`;

describe("long link index names", () => {
  it("migration and emitter give a long link index the same bounded name", () => {
    expect(LONG_PLAIN.length).toBeGreaterThan(63);
    const sql = migrationSql(
      doc(LONG_ENTITIES),
      doc(LONG_ENTITIES, [LONG_LINK]),
    );
    expect(createdIndexNames(sql)).toEqual([LONG_BOUNDED]);
    expect(emittedIndexNames(doc(LONG_ENTITIES, [LONG_LINK]))).toEqual([
      LONG_BOUNDED,
    ]);
    expect(LONG_BOUNDED).toHaveLength(63);
    expect(LONG_BOUNDED).toMatch(/^[a-z][a-z0-9_]{0,62}$/);
    // The junction table and its columns keep their full names.
    expect(sql).toContain(
      'CREATE TABLE "purchase_agreement_delivery_schedule"',
    );
  });

  it("keeps a 63-byte name as it is and shortens a 64-byte one", () => {
    const names = (linkName: string) => {
      const emitted = emittedIndexNames(selfDoc(linkName));
      const sql = migrationSql(doc([entity("Nodes")]), selfDoc(linkName));
      expect(createdIndexNames(sql)).toEqual(emitted);
      return emitted;
    };
    expect(selfPlain("abcdefgh")).toHaveLength(63);
    expect(names("abcdefgh")).toEqual([selfPlain("abcdefgh")]);
    expect(selfPlain("abcdefghi")).toHaveLength(64);
    const [bounded] = names("abcdefghi");
    expect(bounded).toHaveLength(63);
    expect(bounded!.slice(0, 42)).toBe(selfPlain("abcdefghi").slice(0, 42));
    expect(bounded).toMatch(/_[0-9a-f]{16}_key$/);
  });

  it("applies the same bound to an entity's own unique index", () => {
    const at63 = "k".repeat(47);
    const at64 = "k".repeat(48);
    expect(emittedIndexNames(doc([entity("a", [at63])]))).toEqual([
      `a_tenant_id_${at63}_key`,
    ]);
    const [bounded] = emittedIndexNames(doc([entity("a", [at64])]));
    expect(bounded).toHaveLength(63);
    expect(bounded).not.toBe(`a_tenant_id_${at64}_key`);
    expect(
      createdIndexNames(migrationSql(doc([]), doc([entity("a", [at64])]))),
    ).toEqual([bounded]);
  });

  it("lists an entity index's columns in the same order on both routes", () => {
    const keyed = doc([entity("a", ["code", "id"])]);
    const schema = emit(keyed);
    if (!schema.success) throw schema.error;
    expect(
      schema.value.find((file) => file.path === "schema.ts")!.content,
    ).toContain(
      'uniqueIndex("a_tenant_id_code_id_key").on(table.tenant_id, table.code, table.id),',
    );
    expect(migrationSql(doc([]), keyed)).toContain(
      'CREATE UNIQUE INDEX "a_tenant_id_code_id_key" ON "a" ("tenant_id", "code", "id");',
    );
  });

  it("creates the index for an identity key of exactly id", () => {
    expect(migrationSql(doc([]), doc([entity("a", ["id"])]))).toContain(
      'CREATE UNIQUE INDEX "a_tenant_id_id_key" ON "a" ("tenant_id", "id");',
    );
  });

  it("gives names that share their first 63 bytes different short names", () => {
    const shared = "k".repeat(60);
    const [first] = emittedIndexNames(doc([entity("a", [`${shared}x`])]));
    const [second] = emittedIndexNames(doc([entity("a", [`${shared}y`])]));
    expect(`a_tenant_id_${shared}x_key`.slice(0, 63)).toBe(
      `a_tenant_id_${shared}y_key`.slice(0, 63),
    );
    expect(first).not.toBe(second);
    expect(first!.slice(0, 42)).toBe(second!.slice(0, 42));
  });

  it("leaves short names unchanged", () => {
    const entities = [entity("Customer", ["code"]), entity("Project")];
    const links = [link("ASSIGNED", "Customer", "Project")];
    const name = "customer_project_tenant_id_customer_id_project_id_key";
    expect(emittedIndexNames(doc(entities, links))).toEqual([
      "customer_tenant_id_code_key",
      name,
    ]);
    expect(
      createdIndexNames(migrationSql(doc(entities), doc(entities, links))),
    ).toEqual([name]);
  });

  it("drops and replaces a link with a long index name", () => {
    const before = doc(LONG_ENTITIES, [LONG_LINK]);
    const dropped = migrationSql(before, doc(LONG_ENTITIES), [
      { link: "COVERS" },
    ]);
    expect(dropped).toContain(
      'DROP TABLE "purchase_agreement_delivery_schedule";',
    );
    const replacement = link(
      "SUPERSEDES",
      "PurchaseAgreement",
      "DeliverySchedule",
    );
    const replaced = migrationSql(before, doc(LONG_ENTITIES, [replacement]), [
      { link: "COVERS" },
    ]);
    expect(createdIndexNames(replaced)).toEqual([LONG_BOUNDED]);
    expect(replaced.indexOf("DROP TABLE")).toBeLessThan(
      replaced.indexOf("CREATE TABLE"),
    );
  });

  it("plans a change that adds a link with a long index name", () => {
    const result = planOntologyChange(
      doc(LONG_ENTITIES),
      doc(LONG_ENTITIES, [LONG_LINK]),
      { isProxy },
    );
    expect(result.success).toBe(true);
  });
});

describe("unique index name clashes", () => {
  // `a` with identity key `x` has the index `a_tenant_id_x_key`.
  const keyed = entity("a", ["x"]);
  const namedAsIndex = entity("a_tenant_id_x_key");
  const pair = [entity("a"), entity("b")];
  const pairLink = link("PAIR", "a", "b");
  const namedAsLinkIndex = entity("a_b_tenant_id_a_id_b_id_key");
  // Two entity indexes that are both `a_tenant_id_b_tenant_id_c_key`.
  const twins = [
    entity("a", ["b_tenant_id_c"]),
    entity("a_tenant_id_b", ["c"]),
  ];

  it("the emitter refuses a table named as an entity index", () => {
    expect(errorCode(emit(doc([keyed, namedAsIndex])))).toBe("DUPLICATE_NAME");
  });

  it("the emitter refuses a table named as a link index", () => {
    expect(errorCode(emit(doc([...pair, namedAsLinkIndex], [pairLink])))).toBe(
      "DUPLICATE_NAME",
    );
  });

  it("the emitter refuses two indexes with one name", () => {
    expect(errorCode(emit(doc(twins)))).toBe("DUPLICATE_NAME");
  });

  it("the migration refuses a new table named as an existing entity index", () => {
    expect(errorCode(diff(doc([keyed]), doc([keyed, namedAsIndex])))).toBe(
      "DUPLICATE_NAME",
    );
  });

  it("the migration refuses a new table named as a new entity index", () => {
    expect(errorCode(diff(doc([]), doc([keyed, namedAsIndex])))).toBe(
      "DUPLICATE_NAME",
    );
  });

  it("the migration refuses a new table named as an unchanged link index", () => {
    expect(
      errorCode(
        diff(
          doc(pair, [pairLink]),
          doc([...pair, namedAsLinkIndex], [pairLink]),
        ),
      ),
    ).toBe("DUPLICATE_NAME");
  });

  it("the migration refuses a new link index named as an existing table", () => {
    expect(
      errorCode(
        diff(
          doc([...pair, namedAsLinkIndex]),
          doc([...pair, namedAsLinkIndex], [pairLink]),
        ),
      ),
    ).toBe("DUPLICATE_NAME");
  });

  it("the migration refuses two new entity indexes with one name", () => {
    expect(errorCode(diff(doc([]), doc(twins)))).toBe("DUPLICATE_NAME");
  });

  it("the migration refuses a new entity index named as an existing one", () => {
    expect(errorCode(diff(doc([twins[0]!]), doc(twins)))).toBe(
      "DUPLICATE_NAME",
    );
  });

  it("the migration refuses a new entity index named as an existing table", () => {
    expect(
      errorCode(diff(doc([namedAsIndex]), doc([namedAsIndex, keyed]))),
    ).toBe("DUPLICATE_NAME");
  });

  // An older migration left identity constraints unnamed, so PostgreSQL chose
  // free names and such documents exist in databases.
  it("the migration accepts names two existing entities already share", () => {
    expect(diff(doc(twins), doc(twins)).success).toBe(true);
    expect(diff(doc(twins), doc([...twins, entity("z", ["x"])])).success).toBe(
      true,
    );
    const both = [keyed, namedAsIndex];
    expect(diff(doc(both), doc([...both, entity("z")])).success).toBe(true);
  });
});
