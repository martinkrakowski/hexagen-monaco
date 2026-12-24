// @vitest-environment node
//
// The generated verify.ts against a real Postgres: a database built as the
// generated files say passes, and each change to it is refused by name.

import { types } from "node:util";
import {
  createPostgresTargetEmitter,
  decodeOntologyFromNode,
  diffOntologyMigrations,
} from "@hexagen/ontology";
import { Pool } from "pg";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestPgDb } from "../pg-test-db";

type Verify =
  typeof import("../../../../packages/ontology/__tests__/fixtures/example/generated/verify");

const APP = `ontology_check_${process.pid}_${Date.now()}`;
const PASSWORD = "throwaway";

function decode(raw: unknown) {
  const decoded = decodeOntologyFromNode(raw, {
    knownBoundedContexts: new Set(["intake"]),
  });
  if (!decoded.success) throw decoded.error;
  return decoded.value;
}

/** An entity of the general group unless `group` says otherwise. */
const entity = (name: string, id?: string, group = "general") => ({
  name,
  bounded_context: "intake",
  sensitivity_group: group,
  identity_keys: ["code"],
  provenance: ["seed"],
  properties: { code: { type: "string" }, ...(id && { id: { type: id } }) },
});

const document = (
  entities: object[],
  links: [string, string, string][] = [],
  access: object = {
    roles: { owner: ["general", "private"], clerk: ["general"] },
  },
) =>
  decode({
    schema_version: "1.0",
    access,
    entities,
    links: links.map(([from, to, cardinality], i) => ({
      name: `L${i}`,
      from,
      to,
      cardinality,
      join: { from_field: "code", to_field: "code" },
    })),
    kinetic_actions: [],
  });

/** A database with the migration's objects, and the check for it. */
async function build(doc: ReturnType<typeof document>) {
  const emitted = createPostgresTargetEmitter({ isProxy: types.isProxy }).emit(
    doc,
  );
  const plan = diffOntologyMigrations(document([]), doc, {
    isProxy: types.isProxy,
  });
  if (!emitted.success || !plan.success) throw new Error("not emitted");
  const file = (name: string) =>
    emitted.value.find((f) => f.path === name)!.content;
  const exports = {} as Verify;
  new Function(
    "exports",
    ts.transpileModule(file("verify.ts"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
  )(exports);
  const database = await createTestPgDb({ empty: true });
  await database.pool.query(plan.value.files[0]!.content);
  return { database, verify: exports, rls: file("rls.sql") };
}

type Built = Awaited<ReturnType<typeof build>>;
type Options = Parameters<Verify["assertDatabaseReady"]>[1];

/** The findings of one check, or none when the database passes. */
async function findings(
  built: Built,
  client: { query(sql: string): Promise<{ rows: unknown[] }> },
  options?: Options,
): Promise<readonly string[]> {
  try {
    await built.verify.assertDatabaseReady(
      async (sql) => (await client.query(sql)).rows,
      options,
    );
    return [];
  } catch (error) {
    if (!(error instanceof built.verify.DatabaseNotReadyError)) throw error;
    return error.findings;
  }
}

/** The check as the application connects: an ordinary login role. */
async function asApplication(
  built: Built,
  setup: string[] = [],
  options?: Options,
) {
  const url = new URL(built.database.url);
  url.username = APP;
  url.password = PASSWORD;
  const pool = new Pool({ connectionString: url.href, max: 1 });
  try {
    for (const sql of setup) await pool.query(sql);
    const found = await findings(built, pool, options);
    const path = await pool.query("SHOW search_path");
    return { found, searchPath: path.rows[0].search_path as string };
  } finally {
    await pool.end();
  }
}

/** The check after a change, which is then rolled back. */
async function after(built: Built, change: string, options?: Options) {
  const client = await built.database.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(change);
    return await findings(built, client, {
      allowRoleThatBypassesRowSecurity: true,
      ...options,
    });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const example = () =>
  document(
    [entity("Customer"), entity("Project", undefined, "private")],
    [
      ["Project", "Customer", "many_to_one"],
      ["Customer", "Project", "many_to_many"],
    ],
  );

let built: Built;
let shapes: Built;

beforeAll(async () => {
  built = await build(example());
  // Every id type, a self link, a reserved word, custom claims, one reader and none.
  shapes = await build(
    document(
      [
        entity("Order", "string"),
        entity("Flag", "boolean", "private"),
        entity("Note", "uuid", "other"),
      ],
      [
        ["Order", "Order", "many_to_many"],
        ["Order", "Flag", "many_to_one"],
        ["Flag", "Note", "many_to_many"],
      ],
      {
        roles: {
          owner: ["general", "private"],
          auditor: ["other"],
          clerk: ["general"],
        },
        claim_mapping: {
          tenant_claim: "jwt.Tenant",
          role_claim: "jwt.role_name",
        },
      },
    ),
  );
  await built.database.pool.query(
    `CREATE ROLE ${APP} LOGIN NOBYPASSRLS PASSWORD '${PASSWORD}'`,
  );
});

afterAll(async () => {
  await built?.database.pool.query(`DROP OWNED BY ${APP}`);
  await built?.database.pool.query(`DROP ROLE IF EXISTS ${APP}`);
  await built?.database.drop();
  await shapes?.database.drop();
});

describe("a database that holds what the files create", () => {
  it("passes after a migration, for an ordinary role, read only", async () => {
    for (const one of [built, shapes]) {
      const { found, searchPath } = await asApplication(one, [
        "SET default_transaction_read_only = on",
      ]);
      expect(found).toEqual([]);
      expect(searchPath).toBe('"$user", public');
    }
  });

  it("refuses every table and policy of a push alone, and passes after rls.sql", async () => {
    for (const one of [built, shapes]) {
      const client = await one.database.pool.connect();
      const expected: string[] = [];
      try {
        // Policies by name only, before rls.sql.
        const listed = await client.query<{ p: string; t: string }>(
          "SELECT policyname AS p, tablename AS t FROM pg_policies",
        );
        for (const { p, t } of listed.rows) {
          const restrictive = p.endsWith("_tenant_isolation");
          await client.query(
            `DROP POLICY "${p}" ON "${t}"; CREATE POLICY "${p}" ON "${t}"
             AS ${restrictive ? "RESTRICTIVE" : "PERMISSIVE"} FOR ${restrictive ? "ALL" : "SELECT"};
             ALTER TABLE "${t}" NO FORCE ROW LEVEL SECURITY`,
          );
          expected.push(`${t}: policy ${p} has another condition; ${RLS}`);
          if (restrictive) {
            expected.push(`${t}: row level security is not forced; ${RLS}`);
          }
        }
        const { found } = await asApplication(one);
        expect([...found].sort()).toEqual(expected.sort());
      } finally {
        // Also restores the database for the tests after this one.
        await client.query(one.rls);
        client.release();
      }
      expect((await asApplication(one)).found).toEqual([]);
    }
  });

  it("compares the three printed forms of a role condition", async () => {
    const listed = await shapes.database.pool.query<{ qual: string }>(
      "SELECT qual FROM pg_policies WHERE permissive = 'PERMISSIVE'",
    );
    const printed = listed.rows.map((row) => row.qual).join("\n");
    expect(printed).toMatch(/^false$/m);
    expect(printed).toContain("= 'auditor'::text)");
    expect(printed).toContain("= ANY (ARRAY[");
  });

  it("passes with policies recreated from the text the catalog prints", async () => {
    await shapes.database.pool.query(`DO $$ DECLARE p record; BEGIN
      FOR p IN SELECT * FROM pg_policies LOOP
        EXECUTE format('DROP POLICY %I ON %I', p.policyname, p.tablename);
        EXECUTE format('CREATE POLICY %I ON %I AS %s FOR %s USING (%s)', p.policyname,
            p.tablename, p.permissive, p.cmd, p.qual)
          || COALESCE(' WITH CHECK (' || p.with_check || ')', '');
      END LOOP; END $$`);
    expect((await asApplication(shapes)).found).toEqual([]);
  });

  it("passes whatever the connection's search path and quoting are", async () => {
    const { found } = await asApplication(built, [
      "SET search_path = public, pg_catalog",
      "SET quote_all_identifiers = on",
    ]);
    expect(found).toEqual([]);
  });

  it("accepts a plain key of another name and a restrictive policy of yours", async () => {
    expect(
      await after(
        built,
        `ALTER TABLE project RENAME CONSTRAINT project_customer_id_customer_id_fk TO mine;
         CREATE POLICY own ON project AS RESTRICTIVE USING (false)`,
      ),
    ).toEqual([]);
  });
});

const RLS = "run rls.sql";
const APPLY = "apply the generated schema, then run rls.sql";
const COLUMN =
  "push does not see every such change: correct the column in a migration";
const KEY =
  "drop the constraint in a migration and add it as the generated schema has it";
const read = "customer_role_read";
const isolation = "customer_tenant_isolation";
const TENANT =
  "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid";

const policy = (name: string, definition: string) =>
  `DROP POLICY ${name} ON customer; CREATE POLICY ${name} ON customer ${definition}`;
const refKey = "project_customer_id_ref_fk";
const rekey = (tail: string) =>
  `ALTER TABLE project DROP CONSTRAINT ${refKey}, ADD CONSTRAINT ${refKey}
   FOREIGN KEY (customer_id_ref) REFERENCES customer (tenant_ref) ${tail}`;
const column = (definition: string) =>
  `ALTER TABLE project DROP COLUMN customer_id_ref,
   ADD COLUMN customer_id_ref ${definition}`;
const lostKey = `project: foreign key ${refKey} is missing; ${APPLY}`;
const changedKey = `project: foreign key ${refKey} is different or not in force; ${KEY}`;
const columnFinding = (name: string, problem: string) =>
  `project: column ${name} ${problem}; ${COLUMN}`;
const open = (name: string) =>
  `customer: permissive policy "${name}" opens what the generated policies close; drop it, or name it in allowPermissivePolicies`;

describe("a database that differs", () => {
  it.each([
    [
      "row security off",
      "ALTER TABLE customer DISABLE ROW LEVEL SECURITY",
      [`customer: row level security is not enabled; ${RLS}`],
    ],
    [
      "row security not forced",
      "ALTER TABLE customer NO FORCE ROW LEVEL SECURITY",
      [`customer: row level security is not forced; ${RLS}`],
    ],
    [
      "a policy gone",
      `DROP POLICY ${isolation} ON customer`,
      [`customer: policy ${isolation} is missing; ${RLS}`],
    ],
    [
      "a policy without its condition",
      policy(isolation, "AS RESTRICTIVE"),
      [`customer: policy ${isolation} has another condition; ${RLS}`],
    ],
    [
      "a role the ontology no longer has",
      `ALTER POLICY ${read} ON customer USING (current_setting('app.role', true) IN ('clerk', 'owner', 'gone'))`,
      [`customer: policy ${read} has another condition; ${RLS}`],
    ],
    [
      "another WITH CHECK",
      `ALTER POLICY ${isolation} ON customer WITH CHECK (true)`,
      [`customer: policy ${isolation} has another condition; ${RLS}`],
    ],
    [
      "a function of the same name",
      `CREATE FUNCTION public.current_setting(text, boolean) RETURNS text LANGUAGE sql AS 'SELECT ''owner''';
      SET LOCAL search_path = public, pg_catalog;
      ALTER POLICY ${read} ON customer USING (current_setting('app.role', true) IN ('clerk', 'owner'))`,
      [`customer: policy ${read} has another condition; ${RLS}`],
    ],
    [
      "another role of the policy",
      `ALTER POLICY ${read} ON customer TO pg_monitor`,
      [`customer: policy ${read} has another role; ${RLS}`],
    ],
    [
      "another command",
      policy(
        read,
        "FOR ALL USING (current_setting('app.role', true) IN ('clerk', 'owner'))",
      ),
      [`customer: policy ${read} has another command; ${RLS}`],
    ],
    [
      "another kind",
      policy(isolation, `USING (${TENANT}) WITH CHECK (${TENANT})`),
      [`customer: policy ${isolation} has another kind; ${RLS}`],
    ],
    [
      "a permissive policy of yours",
      "CREATE POLICY own ON customer FOR SELECT USING (true)",
      [open("own")],
    ],
    [
      "a reference column gone",
      "ALTER TABLE project DROP COLUMN customer_id_ref",
      [
        columnFinding("customer_id_ref", "is missing").replace(COLUMN, APPLY),
        lostKey,
      ],
    ],
    [
      "another expression",
      column("text GENERATED ALWAYS AS (customer_id::text) STORED"),
      [columnFinding("customer_id_ref", "has another expression"), lostKey],
    ],
    [
      "another type",
      column(
        "varchar GENERATED ALWAYS AS (tenant_id::text || ':' || customer_id::text) STORED",
      ),
      [columnFinding("customer_id_ref", "has another type"), lostKey],
    ],
    [
      "a column that is not generated",
      "ALTER TABLE project ALTER COLUMN customer_id_ref DROP EXPRESSION",
      [columnFinding("customer_id_ref", "is not a stored generated column")],
    ],
    [
      "tenant_id that may be null",
      "ALTER TABLE project ALTER COLUMN tenant_id DROP NOT NULL",
      [columnFinding("tenant_id", "is not NOT NULL")],
    ],
    [
      "a link column that may be null",
      "ALTER TABLE project ALTER COLUMN customer_id DROP NOT NULL",
      [columnFinding("customer_id", "is not NOT NULL")],
    ],
    [
      "the tenant key gone",
      "ALTER TABLE customer DROP CONSTRAINT customer_tenant_ref_key CASCADE",
      [
        `customer: unique constraint customer_tenant_ref_key is missing; ${APPLY}`,
        lostKey,
        `customer_project: foreign key customer_project_customer_id_ref_fk is missing; ${APPLY}`,
      ],
    ],
    [
      "a deferrable tenant key",
      `ALTER TABLE customer DROP CONSTRAINT customer_tenant_ref_key CASCADE,
      ADD CONSTRAINT customer_tenant_ref_key UNIQUE (tenant_ref) DEFERRABLE`,
      [
        `customer: unique constraint customer_tenant_ref_key is different; ${KEY}`,
        lostKey,
        `customer_project: foreign key customer_project_customer_id_ref_fk is missing; ${APPLY}`,
      ],
    ],
    [
      "a reference key gone",
      `ALTER TABLE project DROP CONSTRAINT ${refKey}`,
      [lostKey],
    ],
    ["a reference key that cascades", rekey("ON DELETE CASCADE"), [changedKey]],
    ["a deferrable reference key", rekey("DEFERRABLE"), [changedKey]],
    ["a reference key not validated", rekey("NOT VALID"), [changedKey]],
    [
      "a plain key gone",
      "ALTER TABLE project DROP CONSTRAINT project_customer_id_customer_id_fk",
      [`project: foreign key on customer_id to customer is missing; ${APPLY}`],
    ],
    [
      "disabled key triggers",
      "ALTER TABLE project DISABLE TRIGGER ALL",
      [
        `project: foreign key on customer_id to customer is not in force; ${KEY}`,
        changedKey,
        `customer_project: foreign key on project_id to project is not in force; ${KEY}`,
        `customer_project: foreign key customer_project_project_id_ref_fk is different or not in force; ${KEY}`,
      ],
    ],
    [
      "a table gone",
      "DROP TABLE customer_project",
      [
        `customer_project: the table is missing or is not an ordinary table; ${APPLY}`,
      ],
    ],
  ])("is refused: %s", async (_case, change, expected) => {
    expect(await after(built, change)).toEqual(expected);
  });

  it("accepts a permissive policy of yours only by name", async () => {
    const change = "CREATE POLICY own ON customer USING (true)";
    const allow = { allowPermissivePolicies: ["customer.own"] };
    expect(await after(built, change, allow)).toEqual([]);
    const other = { allowPermissivePolicies: ["project.own"] };
    expect(await after(built, change, other)).toEqual([open("own")]);
  });

  it("is refused for what only PostgreSQL 18 can leave unchecked", async () => {
    const version = await built.database.pool.query("SHOW server_version_num");
    if (Number(version.rows[0].server_version_num) < 180000) return;
    expect(await after(built, rekey("NOT ENFORCED"))).toEqual([changedKey]);
    const unvalidated = `ALTER TABLE project ALTER COLUMN tenant_id DROP NOT NULL;
      ALTER TABLE project ADD CONSTRAINT later NOT NULL tenant_id NOT VALID`;
    expect(await after(built, unvalidated)).toEqual([
      columnFinding("tenant_id", "is not NOT NULL"),
    ]);
  });

  const bypass =
    "the connected role: it is SUPERUSER or has BYPASSRLS, so no policy holds for it; connect as a role without them";

  it("is refused for a role that no policy holds", async () => {
    // The pool's user is a superuser.
    expect(await findings(built, built.database.pool)).toEqual([bypass]);
    await built.database.pool.query(`ALTER ROLE ${APP} BYPASSRLS`);
    try {
      expect((await asApplication(built)).found).toEqual([bypass]);
      const allow = { allowRoleThatBypassesRowSecurity: true };
      expect((await asApplication(built, [], allow)).found).toEqual([]);
    } finally {
      await built.database.pool.query(`ALTER ROLE ${APP} NOBYPASSRLS`);
    }
  });

  it("is refused when the catalog cannot be read", async () => {
    const change = `REVOKE SELECT ON pg_catalog.pg_policy FROM PUBLIC; SET LOCAL ROLE ${APP}`;
    expect(await after(built, change)).toEqual([
      "the database catalog: it could not be read; the check did not pass",
    ]);
  });
});
