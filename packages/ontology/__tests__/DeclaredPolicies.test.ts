// packages/ontology/__tests__/DeclaredPolicies.test.ts
//
// The policies schema.ts declares are the ones rls.sql creates: same tables,
// names, kinds, commands and expressions.

import { describe, expect, it } from "vitest";
import { types } from "node:util";
import {
  createPostgresTargetEmitter,
  type OntologyDocument,
  type OntologyLink,
  type Validated,
} from "../src/index.js";
import { markValidated } from "../src/core/OntologyAst.js";

function entity(name: string, group = "general") {
  return {
    name,
    bounded_context: "intake",
    sensitivity_group: group,
    identity_keys: [],
    provenance: ["seed"],
    properties: { code: { type: "string" as const } },
  };
}

function link(name: string, from: string, to: string): OntologyLink {
  return {
    name,
    from,
    to,
    cardinality: "many_to_many",
    join: { from_field: "code", to_field: "code" },
  };
}

function doc(
  entities: ReturnType<typeof entity>[],
  links: OntologyLink[] = [],
  access: OntologyDocument["access"] = { roles: { owner: ["general"] } },
): Validated<OntologyDocument> {
  return markValidated({
    schema_version: "1.0",
    access,
    entities,
    links,
    kinetic_actions: [],
  });
}

function emitted(document: Validated<OntologyDocument>) {
  const result = createPostgresTargetEmitter({
    isProxy: types.isProxy,
  }).emit(document);
  if (!result.success) throw result.error;
  const file = (path: string) =>
    result.value.find((f) => f.path === path)!.content;
  return { schema: file("schema.ts"), rls: file("rls.sql") };
}

interface Policy {
  table: string;
  name: string;
  as: string;
  for: string;
  using: string;
  withCheck: string | undefined;
}

/** The `CREATE POLICY` lines of rls.sql. */
function created(rls: string): Policy[] {
  const pattern =
    /^CREATE POLICY "(\w+)" ON "(\w+)" AS (\w+) FOR (\w+) USING \((.*?)\)(?: WITH CHECK \((.*)\))?;$/;
  return rls
    .split("\n")
    .filter((line) => line.startsWith("CREATE POLICY "))
    .map((line) => {
      const [, name, table, as, command, using, withCheck] =
        pattern.exec(line)!;
      return {
        table: table!,
        name: name!,
        as: as!.toLowerCase(),
        for: command!.toLowerCase(),
        using: using!,
        withCheck,
      };
    });
}

/** The `pgPolicy` entries of schema.ts, each with the table that declares it. */
function declared(schema: string): Policy[] {
  const text = (literal: string | undefined) =>
    literal === undefined ? undefined : (JSON.parse(literal) as string);
  const string = String.raw`("(?:[^"\\]|\\.)*")`;
  const pattern = new RegExp(
    String.raw`^  pgPolicy_?\(${string}, \{ as: ${string}, for: ${string}, using: sql_?\.raw\(${string}\)(?:, withCheck: sql_?\.raw\(${string}\))? \}\),$`,
  );
  const policies: Policy[] = [];
  let table = "";
  for (const line of schema.split("\n")) {
    table = /pgTable\("(\w+)", \{$/.exec(line)?.[1] ?? table;
    if (!/^ {2}pgPolicy_?\(/.test(line)) continue;
    const match = pattern.exec(line)!;
    policies.push({
      table,
      name: text(match[1])!,
      as: text(match[2])!,
      for: text(match[3])!,
      using: text(match[4])!,
      withCheck: text(match[5]),
    });
  }
  return policies;
}

const byName = (policies: Policy[]) =>
  [...policies].sort((a, b) => a.name.localeCompare(b.name));

// A link whose ends share no reader, several readers, and custom claims.
const SHAPES: [string, Validated<OntologyDocument>][] = [
  [
    "one role, linked and self-linked tables",
    doc(
      [entity("Alpha"), entity("Beta")],
      [link("A", "Alpha", "Beta"), link("B", "Beta", "Beta")],
    ),
  ],
  [
    "several roles and a link with no common reader",
    doc(
      [entity("Alpha", "one"), entity("Beta", "two")],
      [link("A", "Alpha", "Beta")],
      { roles: { first: ["one"], second: ["two"], third: ["two"] } },
    ),
  ],
  [
    "custom claims",
    doc([entity("Alpha")], [], {
      roles: { owner: ["general"] },
      claim_mapping: {
        tenant_claim: "request.jwt.claims.org",
        role_claim: "request.role",
      },
    }),
  ],
  // 46 bytes, the longest table name the policy names allow.
  ["a table name at the limit", doc([entity(`A${"x".repeat(45)}`)])],
];

describe("declared policies", () => {
  it.each(SHAPES)("declares what rls.sql creates: %s", (_name, document) => {
    const { schema, rls } = emitted(document);
    const tables = [...schema.matchAll(/pgTable\("(\w+)"/g)].map((m) => m[1]);
    const expected = created(rls);
    expect(expected).toHaveLength(tables.length * 2);
    // The same text, table by table.
    expect(byName(declared(schema))).toEqual(byName(expected));
    expect(schema).toMatch(
      /import \{[^}]*\bpgPolicy\b[^}]*\} from "drizzle-orm\/pg-core"/,
    );
  });

  it("aliases the imports an entity's variable would hide", () => {
    const { schema, rls } = emitted(doc([entity("PgPolicy"), entity("Sql")]));
    expect(schema).toContain("pgPolicy as pgPolicy_");
    expect(schema).toContain('pgPolicy_("pg_policy_tenant_isolation"');
    expect(schema).toContain("using: sql_.raw(");
    expect(byName(declared(schema))).toEqual(byName(created(rls)));
  });

  it("aliases pgPolicy when a link table takes the name", () => {
    const linked = doc(
      [entity("Pg"), entity("Policy")],
      [link("L", "Pg", "Policy")],
    );
    expect(emitted(linked).schema).toContain("pgPolicy as pgPolicy_");
  });

  it("takes no callback parameter where no entry reads a column", () => {
    const { schema } = emitted(doc([entity("Alpha")]));
    expect(schema).toContain("}, () => [");
  });
});
