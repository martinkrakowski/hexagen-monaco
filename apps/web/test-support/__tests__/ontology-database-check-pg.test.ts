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
  startup?: string,
) {
  const url = new URL(built.database.url);
  if (startup) url.searchParams.set("options", startup);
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
const inherits =
  "customer: the table is a partition, a parent or a child of another table; detach or drop that relation";
const notBuiltIn =
  "uses a function, operator, type or cast that is not built in";
const foreignPolicy = `customer: policy ${isolation} ${notBuiltIn}; drop it, then run rls.sql`;
const fill = (table: string, name: string) =>
  `${table}: column ${name} is not NOT NULL; fill it, then run ALTER TABLE "${table}" ALTER COLUMN "${name}" SET NOT NULL`;
const plainKey = "project_customer_id_customer_id_fk";
const lostPlainKey = `project: foreign key on customer_id to customer is missing; ${APPLY}`;
const replica =
  "the connection: session_replication_role is not 'origin', so foreign keys may not be enforced; reset it";
const moved = (key: string) =>
  `ALTER TABLE project DROP CONSTRAINT ${plainKey}; ${key}`;
const EXPRESSION = "tenant_id::text || ':' || customer_id::text";
// The same printed text as before, bound to an object that is not built in.
const USER_CAST = (from: string, to: string) =>
  `CREATE FUNCTION public.cast_it(${from}) RETURNS ${to} LANGUAGE sql IMMUTABLE AS $$ SELECT NULL::${to} $$;
   CREATE CAST (${from} AS ${to}) WITH FUNCTION public.cast_it(${from});`;
const tenantPolicy = policy(
  isolation,
  `AS RESTRICTIVE USING (${TENANT}) WITH CHECK (${TENANT})`,
);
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
      [fill("project", "customer_id")],
    ],
    [
      "a link column that is generated",
      `ALTER TABLE project DROP COLUMN customer_id CASCADE,
       ADD COLUMN customer_id uuid GENERATED ALWAYS AS (tenant_id) STORED NOT NULL REFERENCES customer (id),
       ADD COLUMN customer_id_ref text GENERATED ALWAYS AS (tenant_id::text || ':' || tenant_id::text) STORED`,
      [
        columnFinding("customer_id", "is generated"),
        columnFinding("customer_id_ref", "has another expression"),
        lostKey,
      ],
    ],
    [
      "an id of another type",
      `ALTER TABLE customer DROP COLUMN tenant_ref CASCADE;
       ALTER TABLE customer DROP COLUMN id CASCADE;
       ALTER TABLE customer ADD COLUMN id varchar NOT NULL,
       ADD COLUMN tenant_ref text CONSTRAINT customer_tenant_ref_key UNIQUE GENERATED ALWAYS AS (tenant_id::text || ':' || id::text) STORED`,
      [
        `customer: column id has another type; ${COLUMN}`,
        lostPlainKey,
        lostKey,
        `customer_project: foreign key on customer_id to customer is missing; ${APPLY}`,
        `customer_project: foreign key customer_project_customer_id_ref_fk is missing; ${APPLY}`,
      ],
    ],
    [
      "a reference column with a collation that is not deterministic",
      `CREATE COLLATION loose (provider = icu, locale = 'und', deterministic = false);
       ${column(`text COLLATE loose GENERATED ALWAYS AS (${EXPRESSION}) STORED`)}`,
      [
        columnFinding("customer_id_ref", "has a nondeterministic collation"),
        lostKey,
      ],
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
      "a tenant key over other columns",
      `ALTER TABLE customer DROP CONSTRAINT customer_tenant_ref_key CASCADE,
      ADD CONSTRAINT customer_tenant_ref_key UNIQUE (tenant_id, tenant_ref)`,
      [
        `customer: unique constraint customer_tenant_ref_key is different; ${KEY}`,
        lostKey,
        `customer_project: foreign key customer_project_customer_id_ref_fk is missing; ${APPLY}`,
      ],
    ],
    [
      "a plain key to another table",
      moved(
        "ALTER TABLE project ADD FOREIGN KEY (customer_id) REFERENCES project (id)",
      ),
      [lostPlainKey],
    ],
    [
      "a plain key to another column of the target",
      moved(`ALTER TABLE customer ADD COLUMN other uuid UNIQUE;
        ALTER TABLE project ADD FOREIGN KEY (customer_id) REFERENCES customer (other)`),
      [lostPlainKey],
    ],
    [
      "a plain key from another column",
      moved(`ALTER TABLE project ADD COLUMN other uuid;
        ALTER TABLE project ADD FOREIGN KEY (other) REFERENCES customer (id)`),
      [lostPlainKey],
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
    [
      "a partitioned table",
      `ALTER TABLE customer_project RENAME TO kept;
       CREATE TABLE customer_project (LIKE kept INCLUDING DEFAULTS INCLUDING GENERATED) PARTITION BY LIST (tenant_id)`,
      [
        `customer_project: the table is missing or is not an ordinary table; ${APPLY}`,
      ],
    ],
    ["a child table", "CREATE TABLE child () INHERITS (customer)", [inherits]],
    [
      "a parent table",
      `CREATE TABLE parent (tenant_id uuid NOT NULL);
       ALTER TABLE customer INHERIT parent`,
      [inherits],
    ],
    [
      "a partition",
      `CREATE TABLE parent (LIKE customer INCLUDING GENERATED) PARTITION BY LIST (tenant_id);
       ALTER TABLE parent ATTACH PARTITION customer DEFAULT`,
      [inherits],
    ],
    [
      "a replication role that skips key triggers",
      "SET LOCAL session_replication_role = 'replica'",
      [replica],
    ],
    [
      "the local replication role",
      "SET LOCAL session_replication_role = 'local'",
      [replica],
    ],
    [
      "an operator that is not built in, printed the same",
      `CREATE FUNCTION public.eq(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT false';
       CREATE OPERATOR public.= (LEFTARG = text, RIGHTARG = text, FUNCTION = public.eq);
       SET LOCAL search_path = public, pg_catalog; ${tenantPolicy}`,
      [foreignPolicy],
    ],
    [
      "a cast that is not built in, in a policy",
      `${USER_CAST("text", "uuid")} ${tenantPolicy}`,
      [foreignPolicy],
    ],
    [
      "a cast that is not built in, in a reference column",
      `${USER_CAST("uuid", "text")} ${column(`text GENERATED ALWAYS AS (${EXPRESSION}) STORED`)}`,
      [`project: column customer_id_ref ${notBuiltIn}; ${COLUMN}`, lostKey],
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
    // Only `true` allows it.
    const truthy = { allowRoleThatBypassesRowSecurity: "false" as never };
    expect(await findings(built, built.database.pool, truthy)).toEqual([
      bypass,
    ]);
    await built.database.pool.query(`ALTER ROLE ${APP} BYPASSRLS`);
    try {
      expect((await asApplication(built)).found).toEqual([bypass]);
      const allow = { allowRoleThatBypassesRowSecurity: true };
      expect((await asApplication(built, [], allow)).found).toEqual([]);
    } finally {
      await built.database.pool.query(`ALTER ROLE ${APP} NOBYPASSRLS`);
    }
  });

  it("is refused when the session user is held by no policy", async () => {
    const change = `SET LOCAL ROLE ${APP}`;
    const strict = { allowRoleThatBypassesRowSecurity: false };
    expect(await after(built, change, strict)).toEqual([bypass]);
  });

  it("is refused when the current role is held by no policy", async () => {
    const role = `${APP}_bypass`;
    await built.database.pool.query(
      `CREATE ROLE ${role} BYPASSRLS; GRANT ${role} TO ${APP}`,
    );
    try {
      const { found } = await asApplication(built, [`SET ROLE ${role}`]);
      expect(found).toEqual([bypass]);
    } finally {
      await built.database.pool.query(`DROP ROLE ${role}`);
    }
  });

  it("is refused for a role setting that skips key triggers", async () => {
    const name = new URL(built.database.url).pathname.slice(1);
    const setting = `ALTER ROLE ${APP} IN DATABASE ${name}`;
    await built.database.pool.query(
      `${setting} SET session_replication_role = 'replica'`,
    );
    try {
      expect((await asApplication(built)).found).toEqual([replica]);
    } finally {
      await built.database.pool.query(
        `${setting} RESET session_replication_role`,
      );
    }
  });

  it("says how to finish a link that a migration added", async () => {
    const before = document([entity("Customer"), entity("Project")]);
    const added = await build(before);
    try {
      const after = document(
        [entity("Customer"), entity("Project")],
        [["Project", "Customer", "many_to_one"]],
      );
      const plan = diffOntologyMigrations(before, after, {
        isProxy: types.isProxy,
      });
      if (!plan.success) throw new Error("not planned");
      await added.database.pool.query(plan.value.files[0]!.content);
      const next = await build(after);
      await next.database.drop();
      await added.database.pool.query(next.rls);
      const check = { ...next, database: added.database };
      const options = { allowRoleThatBypassesRowSecurity: true };
      const found = await findings(check, added.database.pool, options);
      expect(found).toEqual([fill("project", "customer_id")]);
      // The table is empty, so nothing has to be filled.
      await added.database.pool.query(found[0]!.split("then run ")[1]!);
      expect(await findings(check, added.database.pool, options)).toEqual([]);
    } finally {
      await added.database.drop();
    }
  });

  const preset = (name: string, source: string) =>
    `the connection: ${name} already has a value before the application set one${source}; remove the default, or run the check on a new connection before a tenant is set`;
  const UNSEEN = "";
  const from = (scope: string) => ` (a default of ${scope})`;
  const database = (one: Built) => new URL(one.database.url).pathname.slice(1);
  const TENANT_ID = "33333333-3333-4333-8333-333333333333";

  /** Runs `check` while `target` has this default. */
  async function withDefault(
    target: string,
    name: string,
    value: string,
    check: () => Promise<void>,
  ) {
    const pool = built.database.pool;
    await pool.query(`ALTER ${target} SET ${name} = '${value}'`);
    try {
      await check();
    } finally {
      await pool.query(`ALTER ${target} RESET ${name}`);
    }
  }

  it.each([
    ["app.tenant_id", "the role", () => `ROLE ${APP}`],
    [
      "app.tenant_id",
      "the role in this database",
      () => `ROLE ${APP} IN DATABASE ${database(built)}`,
    ],
    ["app.tenant_id", "the database", () => `DATABASE ${database(built)}`],
    ["app.role", "the role", () => `ROLE ${APP}`],
  ])("is refused: a default of %s for %s", async (name, scope, target) => {
    await withDefault(target(), name, TENANT_ID, async () => {
      expect((await asApplication(built)).found).toEqual([
        preset(name, from(scope)),
      ]);
      // Found also when the session hides it.
      const { found } = await asApplication(built, [`SET ${name} = ''`]);
      expect(found).toEqual([preset(name, from(scope))]);
    });
  });

  it.each(["app.tenant_id", "app.role"])(
    "is refused: %s set by the connection string or before the check",
    async (name) => {
      const startup = `-c ${name}=${TENANT_ID}`;
      const connected = await asApplication(built, [], {}, startup);
      expect(connected.found).toEqual([preset(name, UNSEEN)]);
      const set = await asApplication(built, [`SET ${name} = 'x'`]);
      expect(set.found).toEqual([preset(name, UNSEEN)]);
    },
  );

  it("passes with a setting that is empty, or was set and reset", async () => {
    await withDefault(`ROLE ${APP}`, "app.tenant_id", "", async () => {
      expect((await asApplication(built)).found).toEqual([]);
    });
    const { found } = await asApplication(built, [
      `SET app.tenant_id = '${TENANT_ID}'`,
      "RESET app.tenant_id",
      "SET app.role = ''",
    ]);
    expect(found).toEqual([]);
  });

  it("passes with a default for another database", async () => {
    const target = `ROLE ${APP} IN DATABASE ${database(shapes)}`;
    await withDefault(target, "app.tenant_id", TENANT_ID, async () => {
      expect((await asApplication(built)).found).toEqual([]);
    });
  });

  it("passes with a default for another role", async () => {
    const role = `${APP}_other`;
    await built.database.pool.query(`CREATE ROLE ${role}`);
    try {
      await withDefault(`ROLE ${role}`, "app.role", "owner", async () => {
        expect((await asApplication(built)).found).toEqual([]);
      });
    } finally {
      await built.database.pool.query(`DROP ROLE ${role}`);
    }
  });

  it("reads the settings the ontology names, in any case", async () => {
    const startup = `-c jwt.tenant=${TENANT_ID} -c app.tenant_id=ignored`;
    const connected = await asApplication(shapes, [], {}, startup);
    expect(connected.found).toEqual([preset("jwt.Tenant", UNSEEN)]);
    await withDefault(`ROLE ${APP}`, '"JWT.ROLE_NAME"', "clerk", async () => {
      expect((await asApplication(shapes)).found).toEqual([
        preset("jwt.role_name", from("the role")),
      ]);
    });
  });

  /** Runs `check` with a role the application can switch to. */
  async function withRole(check: (role: string) => Promise<void>) {
    const role = `${APP}_reader`;
    await built.database.pool.query(
      `CREATE ROLE ${role}; GRANT ${role} TO ${APP}`,
    );
    try {
      await check(role);
    } finally {
      await built.database.pool.query(`DROP ROLE ${role}`);
    }
  }

  it("finds a default of the session user after SET ROLE", async () => {
    await withRole(async (role) => {
      await withDefault(`ROLE ${APP}`, "app.tenant_id", TENANT_ID, async () => {
        const setup = ["SET app.tenant_id = ''", `SET ROLE ${role}`];
        expect((await asApplication(built, setup)).found).toEqual([
          preset("app.tenant_id", from("the role")),
        ]);
      });
    });
  });

  it("finds a default for all roles that the session hides", async () => {
    // For every database of the server, so on a name no other file reads.
    await withDefault("ROLE ALL", "jwt.tenant", TENANT_ID, async () => {
      const setup = ["SET jwt.tenant = ''"];
      expect((await asApplication(shapes, setup)).found).toEqual([
        preset("jwt.Tenant", from("all roles")),
      ]);
    });
  });

  it("takes none for an unset role setting", async () => {
    const claimed = await build(
      document([entity("Customer")], [], {
        roles: { owner: ["general"] },
        claim_mapping: { tenant_claim: "app.tenant_id", role_claim: "role" },
      }),
    );
    try {
      expect((await asApplication(claimed)).found).toEqual([]);
      // Only for `role`: elsewhere it is a value like any other.
      const other = await asApplication(built, [], {}, "-c app.role=none");
      expect(other.found).toEqual([preset("app.role", UNSEEN)]);
      await withRole(async (role) => {
        const { found } = await asApplication(claimed, [`SET ROLE ${role}`]);
        expect(found).toEqual([preset("role", UNSEEN)]);
      });
    } finally {
      await claimed.database.drop();
    }
  });

  it("is refused when the catalog cannot be read", async () => {
    const change = `REVOKE SELECT ON pg_catalog.pg_policy FROM PUBLIC; SET LOCAL ROLE ${APP}`;
    expect(await after(built, change)).toEqual([
      "the database catalog: it could not be read; the check did not pass",
    ]);
  });
});

describe("a one-to-one link", () => {
  const INDEX = "project_tenant_id_customer_id_key";
  const pair = [entity("Customer"), entity("Project")];
  const linked = () => document(pair, [["Project", "Customer", "one_to_one"]]);
  const TENANTS = [
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  ] as const;
  const [A, B] = TENANTS;
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const row = (tenant: string, n: number) =>
    `'${id(n)}', '${tenant}', 's', 'r', 'l', 'c${n}'`;
  const COLUMNS =
    "id, tenant_id, source_system, source_record_id, source_location, code";
  const customer = (tenant: string, n: number) =>
    `INSERT INTO customer (${COLUMNS}) VALUES (${row(tenant, n)})`;
  const project = (tenant: string, n: number, to: number) =>
    `INSERT INTO project (${COLUMNS}, customer_id) VALUES (${row(tenant, n)}, '${id(to)}')`;
  const again = { code: "23505", constraint: INDEX };
  const finding = (problem: string, fix: string) => [
    `project: unique index ${INDEX} ${problem}; ${fix}`,
  ];
  const DIFFERENT = finding(
    "is different or not in force",
    "drop it in a migration and add it as the generated schema has it",
  );
  const MISSING = finding("is missing", APPLY);
  const replaced = (index: string) => `DROP INDEX ${INDEX}; ${index}`;
  const created = (rest: string) =>
    replaced(`CREATE UNIQUE INDEX ${INDEX} ON project ${rest}`);
  // A class of your own: uniqueness is what its comparison calls equal.
  const OWN_CLASS = `CREATE FUNCTION public.never_equal(uuid, uuid) RETURNS integer LANGUAGE sql IMMUTABLE
      AS $$ SELECT CASE WHEN $1 < $2 THEN -1 ELSE 1 END $$;
    CREATE OPERATOR CLASS public.loose_uuid FOR TYPE uuid USING btree AS
      OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >,
      FUNCTION 1 public.never_equal(uuid, uuid);`;
  const loose = created("(tenant_id, customer_id public.loose_uuid)");
  const flag = (column: string) =>
    `UPDATE pg_catalog.pg_index SET ${column} = false WHERE indexrelid = '${INDEX}'::regclass`;

  let one: Built;
  beforeAll(async () => {
    one = await build(linked());
  });
  afterAll(async () => {
    await one?.database.drop();
  });

  it("passes the check, and takes one row for each target", async () => {
    expect((await asApplication(one)).found).toEqual([]);
    const { pool } = one.database;
    await pool.query(`${customer(A, 1)}; ${project(A, 2, 1)}`);
    await expect(pool.query(project(A, 3, 1))).rejects.toMatchObject(again);
    await pool.query(`${customer(B, 4)}; ${project(B, 5, 4)}`);
    // An id is the primary key, so only its own tenant can link to it.
    await expect(pool.query(project(B, 6, 1))).rejects.toMatchObject({
      code: "23503",
    });
  });

  it.each([
    ["gone", `DROP INDEX ${INDEX}`, MISSING],
    [
      "under another name",
      `ALTER INDEX ${INDEX} RENAME TO other_name`,
      MISSING,
    ],
    [
      "not unique",
      replaced(`CREATE INDEX ${INDEX} ON project (tenant_id, customer_id)`),
      DIFFERENT,
    ],
    ["without tenant_id", created("(customer_id)"), DIFFERENT],
    ["with a column more", created("(tenant_id, customer_id, id)"), DIFFERENT],
    ["in another order", created("(customer_id, tenant_id)"), DIFFERENT],
    [
      "with the link column only included",
      created("(tenant_id) INCLUDE (customer_id)"),
      DIFFERENT,
    ],
    ["with an operator class of your own", `${OWN_CLASS} ${loose}`, DIFFERENT],
    [
      "on another table",
      replaced(`CREATE TABLE other (tenant_id uuid, customer_id uuid);
        CREATE UNIQUE INDEX ${INDEX} ON other (tenant_id, customer_id)`),
      MISSING,
    ],
    [
      "with an expression more",
      created("(tenant_id, customer_id, lower(source_location))"),
      DIFFERENT,
    ],
    [
      "with an expression in place of the link column",
      created("(tenant_id, lower(source_location)) INCLUDE (customer_id)"),
      DIFFERENT,
    ],
    [
      "partial",
      created("(tenant_id, customer_id) WHERE source_system = 's'"),
      DIFFERENT,
    ],
    [
      "deferrable",
      replaced(
        `ALTER TABLE project ADD CONSTRAINT ${INDEX} UNIQUE (tenant_id, customer_id) DEFERRABLE`,
      ),
      DIFFERENT,
    ],
    ["invalid", flag("indisvalid"), DIFFERENT],
    ["not ready", flag("indisready"), DIFFERENT],
  ])("is refused with its index %s", async (_case, change, expected) => {
    expect(await after(one, change)).toEqual(expected);
  });

  it("takes a second row under an operator class of your own", async () => {
    const client = await one.database.pool.connect();
    try {
      await client.query(`BEGIN; ${OWN_CLASS} ${loose}`);
      await client.query(customer(A, 7));
      await client.query(project(A, 8, 7));
      await expect(client.query(project(A, 9, 7))).resolves.toBeDefined();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("checks every one-to-one index of a table", async () => {
    const two = await build(
      document(
        [...pair, entity("Site")],
        [
          ["Project", "Customer", "one_to_one"],
          ["Project", "Site", "one_to_one"],
        ],
      ),
    );
    try {
      for (const name of [INDEX, "project_tenant_id_site_id_key"]) {
        expect(await after(two, `DROP INDEX ${name}`)).toEqual([
          MISSING[0]!.replace(INDEX, name),
        ]);
      }
    } finally {
      await two.database.drop();
    }
  });

  it("gets its index when a migration adds it, and loses it with the link", async () => {
    const added = await build(document(pair));
    const migrate = async (
      from: ReturnType<typeof document>,
      to: ReturnType<typeof document>,
    ) => {
      const plan = diffOntologyMigrations(from, to, {
        isProxy: types.isProxy,
        allowDestructive: [{ link: "L0" }],
      });
      if (!plan.success) throw new Error("not planned");
      await added.database.pool.query(plan.value.files[0]!.content);
    };
    const { pool } = added.database;
    const indexes = async () =>
      (
        await pool.query(
          `SELECT 1 FROM pg_indexes WHERE indexname = '${INDEX}'`,
        )
      ).rowCount;
    try {
      await pool.query(`${customer(A, 1)}`);
      await pool.query(
        `INSERT INTO project (${COLUMNS}) VALUES (${row(A, 2)}), (${row(A, 3)})`,
      );
      await migrate(document(pair), linked());
      expect(await indexes()).toBe(1);
      const fill = `UPDATE project SET customer_id = '${id(1)}'`;
      await expect(pool.query(fill)).rejects.toMatchObject(again);
      await pool.query(`${fill} WHERE id = '${id(2)}'`);
      await migrate(linked(), document(pair));
      expect(await indexes()).toBe(0);
    } finally {
      await added.database.drop();
    }
  });
});
