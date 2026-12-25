// @vitest-environment node
//
// `hexagen ontology push` against a real Postgres: the runner's transaction,
// with a stand-in for the planner (drizzle-kit is not a package of this repo)
// that returns statements as drizzle-kit 0.31.11 wrote them for the example.

import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runOntologyPush,
  type LoadProject,
  type PushClient,
} from "../../../../packages/sync/src/commands/ontology/push";
import { runOntologyGenerate } from "../../../../packages/sync/src/commands/ontology/generate";
import { createTestPgDb } from "../pg-test-db";
import CHANGES from "./fixtures/ontology-push-changes.json";
import PLAN from "./fixtures/ontology-push-plan.json";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const EXAMPLE = `${REPO_ROOT}packages/ontology/__tests__/fixtures/example`;
const TENANT_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INDEX =
  'CREATE UNIQUE INDEX "extra" ON "customer" USING btree ("email");';

let database: Awaited<ReturnType<typeof createTestPgDb>>;
beforeEach(async () => {
  database = await createTestPgDb({ empty: true });
});
afterEach(async () => {
  await database.drop();
});

/** The runner's connection, with `sql` statements seen and optionally broken. */
function project(
  statements: string[] | Error,
  options: {
    failAt?: number;
    seen?: string[];
    hasDataLoss?: boolean;
    send?: (sql: string) => string;
  } = {},
): LoadProject {
  let count = 0;
  return () => ({
    connect: async (url) => {
      const client = new Client({ connectionString: url });
      await client.connect();
      return {
        query: async (sql: string) => {
          options.seen?.push(sql);
          if (++count === options.failAt) {
            throw Object.assign(new Error(`lost ${url}`), { code: "XX000" });
          }
          return client.query(options.send?.(sql) ?? sql);
        },
        end: () => client.end(),
      } satisfies PushClient;
    },
    plan: async () => {
      if (statements instanceof Error) throw statements;
      return {
        statementsToExecute: statements,
        hasDataLoss: options.hasDataLoss ?? false,
      };
    },
  });
}

const push = (load: LoadProject, apply = true, url = database.url) =>
  runOntologyPush(
    { trust: true, root: EXAMPLE, apply, env: { DATABASE_URL: url } },
    load,
  );

/** Everything the runner could change, rows included. */
async function snapshot(): Promise<string> {
  const { pool } = database;
  const parts = await Promise.all(
    [
      `SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`,
      `SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) FROM pg_constraint
       WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' ORDER BY 1, 2`,
      "SELECT * FROM pg_policies ORDER BY tablename, policyname",
      "SELECT typname FROM pg_type WHERE typnamespace = 'public'::regnamespace ORDER BY 1",
    ].map((sql) => pool.query(sql)),
  );
  const tables = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  for (const { t } of tables.rows) {
    parts.push(await pool.query(`SELECT * FROM "${t}" ORDER BY 1, 2, 3`));
  }
  return JSON.stringify(parts.map((part) => part.rows));
}

const customer = (tenant: string, n: number) =>
  `INSERT INTO customer (id, tenant_id, source_system, source_record_id, source_location, email, display_name)
   VALUES ('00000000-0000-4000-8000-00000000000${n}', '${tenant}', 's', 'r', 'l', 'e${n}', 'name-${n}')`;
const link = (tenant: string, to: number) =>
  `INSERT INTO project (id, tenant_id, source_system, source_record_id, source_location, project_code, status, customer_id)
   VALUES (gen_random_uuid(), '${tenant}', 's', 'r', 'l', 'p${to}', 'open', '00000000-0000-4000-8000-00000000000${to}')`;

async function filled() {
  expect((await push(project(PLAN))).err).toEqual([]);
  for (const sql of [
    customer(TENANT_A, 1),
    customer(TENANT_B, 2),
    link(TENANT_A, 1),
  ]) {
    await database.pool.query(sql);
  }
}

describe("ontology push on an empty database", () => {
  it("changes nothing in a dry run, and lists the plan and the locks", async () => {
    const before = await snapshot();
    const outcome = await push(project(PLAN), false);
    expect(outcome).toMatchObject({ exitCode: 0, err: [] });
    const printed = outcome.out.join("\n");
    expect(printed).toContain('CREATE TABLE "customer"');
    expect(printed).toContain("ACCESS EXCLUSIVE");
    expect(printed).toContain("Nothing was changed");
    expect(await snapshot()).toBe(before);
  });

  it("creates the tables and their policies in one transaction", async () => {
    const seen: string[] = [];
    const outcome = await push(project(PLAN, { seen }));
    expect(outcome).toMatchObject({ exitCode: 0, err: [] });
    expect(seen.filter((sql) => /^(BEGIN|COMMIT)\b/.test(sql))).toEqual([
      "BEGIN READ ONLY",
      "BEGIN ISOLATION LEVEL READ COMMITTED",
      "COMMIT",
    ]);
    expect(seen).toContain("SET LOCAL lock_timeout = '5s'");
    expect(seen).toContain("SET LOCAL statement_timeout = '5min'");
    expect(seen).toContain("SET LOCAL search_path = pg_catalog, public");
    expect(seen.join("\n").length).toBeGreaterThan(0);
    expect(seen.join("\n")).not.toMatch(
      /SET\b.*(session_replication_role|app\.)/i,
    );
    const forced = await database.pool.query(
      "SELECT count(*)::int AS n FROM pg_class WHERE relforcerowsecurity",
    );
    const conditions = await database.pool.query(
      "SELECT count(*)::int AS n FROM pg_policies WHERE qual IS NOT NULL",
    );
    expect([forced.rows[0].n, conditions.rows[0].n]).toEqual([3, 6]);
  });
});

describe("ontology push on a database with rows", () => {
  it("runs the policy statements when the plan is empty", async () => {
    await filled();
    await database.pool.query(
      `DROP POLICY customer_role_read ON customer;
       CREATE POLICY customer_role_read ON customer FOR SELECT;
       ALTER TABLE project NO FORCE ROW LEVEL SECURITY`,
    );
    const outcome = await push(project([]));
    expect(outcome).toMatchObject({ exitCode: 0, err: [] });
    const left = await database.pool.query(
      `SELECT 1 FROM pg_policies WHERE qual IS NULL
       UNION ALL SELECT 1 FROM pg_class WHERE relname = 'project' AND NOT relforcerowsecurity`,
    );
    expect(left.rowCount).toBe(0);
  });

  it("fills in nothing where a link has no value, and says what to do", async () => {
    await filled();
    // As hexagen's own migration leaves a link added to a table with rows.
    await database.pool.query(
      `ALTER TABLE project ALTER COLUMN customer_id DROP NOT NULL;
       UPDATE project SET customer_id = NULL`,
    );
    const required =
      'ALTER TABLE "project" ALTER COLUMN "customer_id" SET NOT NULL;';
    const before = await snapshot();
    const outcome = await push(project([required]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain(
      "rows of project have no value in customer_id",
    );
    expect(await snapshot()).toBe(before);
    await database.pool.query(
      "UPDATE project SET customer_id = '00000000-0000-4000-8000-000000000001'",
    );
    expect(await push(project([required]))).toMatchObject({ exitCode: 0 });
    const column = await database.pool.query(
      `SELECT attnotnull::text AS value FROM pg_attribute
       WHERE attrelid = 'project'::regclass AND attname = 'customer_id'`,
    );
    expect(column.rows[0].value).toBe("true");
  });

  it("rolls back and shows the check's hint when a link stays nullable", async () => {
    await filled();
    await database.pool.query(
      "ALTER TABLE project ALTER COLUMN customer_id DROP NOT NULL",
    );
    const before = await snapshot();
    const outcome = await push(project([INDEX]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain(
      'ALTER TABLE "project" ALTER COLUMN "customer_id" SET NOT NULL',
    );
    expect(await snapshot()).toBe(before);
  });

  it.each([
    ["a truncate", ['truncate table "customer" cascade;'], false],
    [
      "a dropped column",
      ['ALTER TABLE "project" DROP COLUMN "status";'],
      false,
    ],
    [
      "a user's policy to drop",
      ['DROP POLICY "own" ON "customer" CASCADE;'],
      false,
    ],
    ["reported data loss", [INDEX], true],
  ])(
    "refuses a plan with %s and changes nothing",
    async (_case, statements, hasDataLoss) => {
      await filled();
      const before = await snapshot();
      const outcome = await push(
        project([INDEX, ...statements], { hasDataLoss }),
      );
      expect(outcome.exitCode).toBe(1);
      const said = outcome.err.join("\n");
      expect(said).toContain("Never run a TRUNCATE from this list.");
      expect(said).not.toContain("migrat");
      expect(await snapshot()).toBe(before);
    },
  );

  it("says how to answer what the planner asks, and names no migration", async () => {
    await filled();
    const before = await snapshot();
    const asked = new Error("Interactive prompts require a TTY terminal");
    const outcome = await push(project(asked));
    expect(outcome.exitCode).toBe(1);
    const said = outcome.err.join("\n");
    expect(said).toContain("ALTER ... RENAME");
    expect(said).toContain("For a renamed entity no short route is known.");
    expect(said).not.toContain("migrat");
    expect(await snapshot()).toBe(before);
  });

  it("names the new column that a plan would truncate a table for", async () => {
    await filled();
    const statements = [
      'truncate table "customer" cascade;',
      'ALTER TABLE "customer" ADD COLUMN "phone" text NOT NULL;',
    ];
    const outcome = await push(project(statements, { hasDataLoss: true }));
    expect(outcome.err.join("\n")).toContain(
      "For a new column, customer.phone: add it without NOT NULL",
    );
  });

  it("leaves everything as it was when any one query fails", async () => {
    await filled();
    await database.pool.query(
      "ALTER TABLE project NO FORCE ROW LEVEL SECURITY",
    );
    const before = await snapshot();
    const seen: string[] = [];
    expect((await push(project([INDEX], { seen }))).exitCode).toBe(0);
    expect(await snapshot()).not.toBe(before);
    await database.pool.query(
      "DROP INDEX extra; ALTER TABLE project NO FORCE ROW LEVEL SECURITY",
    );
    const restored = await snapshot();
    for (let failAt = 1; failAt <= seen.length; failAt++) {
      const outcome = await push(project([INDEX], { failAt }));
      const step = `query ${failAt}: ${seen[failAt - 1]!.slice(0, 60)}`;
      expect(outcome.exitCode, step).toBe(1);
      expect(JSON.stringify(outcome), step).not.toContain(database.url);
      expect(await snapshot(), step).toBe(restored);
    }
  });

  it("rolls back when a key meets rows of another tenant, without printing values", async () => {
    await filled();
    await database.pool.query(
      `ALTER TABLE project DROP CONSTRAINT project_customer_id_ref_fk; ${link(TENANT_A, 2)}`,
    );
    const before = await snapshot();
    const key = PLAN.find((sql) =>
      sql.includes('"project_customer_id_ref_fk"'),
    )!;
    const outcome = await push(project([INDEX, key]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain("23503");
    expect(outcome.err.join("\n")).toContain("project_customer_id_ref_fk");
    expect(JSON.stringify(outcome).length).toBeGreaterThan(0);
    expect(JSON.stringify(outcome)).not.toContain(TENANT_A);
    expect(await snapshot()).toBe(before);
  });

  it("rolls back when rows already share the target of a unique link", async () => {
    await filled();
    const shared = "00000000-0000-4000-8000-000000000001";
    await database.pool.query(
      `INSERT INTO project (id, tenant_id, source_system, source_record_id, source_location, project_code, status, customer_id)
       VALUES (gen_random_uuid(), '${TENANT_A}', 's', 'r', 'l', 'p9', 'open', '${shared}')`,
    );
    const before = await snapshot();
    const name = "project_tenant_id_customer_id_key";
    const outcome = await push(
      project([
        `CREATE UNIQUE INDEX "${name}" ON "project" USING btree ("tenant_id","customer_id");`,
      ]),
    );
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain(`23505 project ${name}`);
    expect(JSON.stringify(outcome)).not.toContain(TENANT_A);
    expect(JSON.stringify(outcome)).not.toContain(shared);
    expect(await snapshot()).toBe(before);
  });

  it("rolls back when the check of the database finds something", async () => {
    await filled();
    await database.pool.query("ALTER TABLE project DISABLE TRIGGER ALL");
    const before = await snapshot();
    const outcome = await push(project([INDEX]));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain("is not in force");
    expect(await snapshot()).toBe(before);
  });

  it.each(["on the database", "in the address"])(
    "refuses with the check's hint when a tenant is set %s",
    async (where) => {
      await filled();
      const name = new URL(database.url).pathname.slice(1);
      const address = new URL(database.url);
      if (where === "in the address") {
        address.searchParams.set("options", `-c app.tenant_id=${TENANT_A}`);
      } else {
        await database.pool.query(
          `ALTER DATABASE "${name}" SET app.tenant_id = '${TENANT_A}'`,
        );
      }
      const before = await snapshot();
      const outcome = await runOntologyPush(
        {
          trust: true,
          root: EXAMPLE,
          apply: true,
          env: { DATABASE_URL: address.href },
        },
        project([INDEX]),
      );
      expect(outcome.exitCode).toBe(1);
      const said = outcome.err.join("\n");
      expect(said).toContain("app.tenant_id already has a value");
      expect(said.length).toBeGreaterThan(0);
      expect(said).not.toContain(TENANT_A);
      expect(await snapshot()).toBe(before);
    },
  );

  it("does not report success when COMMIT answers with a rollback", async () => {
    await filled();
    const before = await snapshot();
    const send = (sql: string) => (sql === "COMMIT" ? "ROLLBACK" : sql);
    const outcome = await push(project([INDEX], { send }));
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain("nothing was applied");
    expect(await snapshot()).toBe(before);
  });

  it("reads the code of an error that wraps the server's", async () => {
    const wrapped = new Error("query failed", { cause: { code: "42501" } });
    const outcome = await push(project(wrapped));
    expect(outcome.err).toEqual(["planning failed (42501)"]);
  });

  it("reads the committed state under the lock whatever the default isolation", async () => {
    await filled();
    const name = new URL(database.url).pathname.slice(1);
    await database.pool.query(
      `ALTER DATABASE "${name}" SET default_transaction_isolation = 'repeatable read'`,
    );
    const outcome = await runOntologyPush(
      {
        trust: true,
        root: EXAMPLE,
        apply: true,
        env: { DATABASE_URL: database.url },
      },
      (...args) => {
        let plans = 0;
        return {
          ...project([])(...args),
          plan: async () => {
            // Committed by another session after this one took the lock.
            if (++plans === 2) {
              await database.pool.query(
                "CREATE POLICY own ON customer FOR SELECT USING (true)",
              );
            }
            return { statementsToExecute: [], hasDataLoss: false };
          },
        };
      },
    );
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain('"own"');
  });

  it("runs the statements in schema public whatever the search path", async () => {
    await filled();
    const name = new URL(database.url).pathname.slice(1);
    await database.pool.query(
      `CREATE SCHEMA other; CREATE TABLE other.customer (email text, tenant_id uuid);
       ALTER DATABASE "${name}" SET search_path = other, public`,
    );
    expect(await push(project([INDEX]))).toMatchObject({ exitCode: 0 });
    const made = await database.pool.query(
      "SELECT schemaname AS s FROM pg_indexes WHERE indexname = 'extra'",
    );
    expect(made.rows).toEqual([{ s: "public" }]);
  });

  it("gives up after the lock timeout", async () => {
    await filled();
    const holder = await database.pool.connect();
    const before = await snapshot();
    try {
      await holder.query("BEGIN; LOCK TABLE customer IN ACCESS SHARE MODE");
      const outcome = await push(project([]));
      expect(outcome.exitCode).toBe(1);
      expect(outcome.err.join("\n")).toContain("55P03");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await snapshot()).toBe(before);
  }, 30_000);

  it("refuses a second runner while one holds the lock", async () => {
    await filled();
    let second: Awaited<ReturnType<typeof push>> | undefined;
    const first = await runOntologyPush(
      {
        trust: true,
        root: EXAMPLE,
        apply: true,
        env: { DATABASE_URL: database.url },
      },
      (...args) => {
        const inner = project([])(...args);
        let plans = 0;
        return {
          ...inner,
          plan: async (client) => {
            // The second plan is made with the lock held.
            if (++plans === 2) second = await push(project([]));
            return inner.plan(client);
          },
        };
      },
    );
    expect(first.exitCode).toBe(0);
    expect(second).toMatchObject({ exitCode: 1 });
    expect(second!.err.join("\n")).toContain("another run");
  });
});

describe("enum values with quotes and backslashes", () => {
  it("stay values when the database reads backslashes as escapes", async () => {
    const values = ["!\\", "); DROP TABLE keepme; --"];
    const name = new URL(database.url).pathname.slice(1);
    await database.pool.query(
      `CREATE TABLE keepme (x int);
       ALTER DATABASE "${name}" SET standard_conforming_strings = off`,
    );
    const type = `CREATE TYPE "public"."project_status_enum" AS ENUM('${values.join("', '")}');`;
    const plan = PLAN.map((sql) =>
      sql.startsWith("CREATE TYPE") ? type : sql,
    );
    expect(await push(project(plan))).toMatchObject({ exitCode: 0, err: [] });
    const made = await database.pool.query(
      `SELECT (to_regclass('public.keepme') IS NOT NULL)::text AS kept,
              enum_range(NULL::project_status_enum)::text[] AS labels`,
    );
    expect(made.rows).toEqual([{ kept: "true", labels: values }]);
  });
});

describe("ontology push as an owner that the policies hold", () => {
  let owner: string;
  let address: string;
  beforeEach(async () => {
    owner = `push_owner_${new URL(database.url).pathname.slice(1)}`.slice(
      0,
      63,
    );
    const url = new URL(database.url);
    url.username = owner;
    url.password = "throwaway";
    address = url.href;
    await database.pool.query(
      `CREATE ROLE "${owner}" LOGIN PASSWORD 'throwaway';
       GRANT CREATE, USAGE ON SCHEMA public TO "${owner}"`,
    );
    expect((await push(project(PLAN), true, address)).err).toEqual([]);
    for (const sql of [customer(TENANT_A, 1), customer(TENANT_B, 2)]) {
      await database.pool.query(sql);
    }
    await database.pool.query(link(TENANT_A, 1));
  });
  afterEach(async () => {
    await database.pool.query(`DROP OWNED BY "${owner}" CASCADE`);
    await database.pool.query(`DROP ROLE "${owner}"`);
  });

  const keys = PLAN.filter((sql) => sql.includes('_ref") REFERENCES'));
  const uniques = [
    'ALTER TABLE "customer" ADD CONSTRAINT "customer_tenant_ref_key" UNIQUE("tenant_ref");',
    'ALTER TABLE "project" ADD CONSTRAINT "project_tenant_ref_key" UNIQUE("tenant_ref");',
  ];
  const column = (table: string, name: string, from: string) =>
    `ALTER TABLE "${table}" ADD COLUMN "${name}" text GENERATED ALWAYS AS (tenant_id::text || ':' || ${from}::text) STORED;`;
  const columns = [
    column("customer", "tenant_ref", "id"),
    column("project", "tenant_ref", "id"),
    column("project", "customer_id_ref", "customer_id"),
    column("customer_project", "customer_id_ref", "customer_id"),
    column("customer_project", "project_id_ref", "project_id"),
  ];
  const projectKey = keys.filter((sql) =>
    sql.includes('"project_customer_id_ref_fk"'),
  );

  /** The tables of a release without reference columns, rows kept. */
  async function withoutReferences() {
    await database.pool.query(
      `ALTER TABLE customer_project DROP COLUMN customer_id_ref, DROP COLUMN project_id_ref;
       ALTER TABLE project DROP COLUMN customer_id_ref, DROP COLUMN tenant_ref;
       ALTER TABLE customer DROP COLUMN tenant_ref`,
    );
    return [...columns, ...uniques, ...keys];
  }

  const crossTenant = async () => {
    await database.pool.query(link(TENANT_A, 2));
    const before = await snapshot();
    return async (statements: string[]) => {
      const outcome = await push(project(statements), true, address);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.err.join("\n")).toContain("23503");
      expect(await snapshot()).toBe(before);
    };
  };

  it("sees every row when it adds a key that was dropped", async () => {
    await database.pool.query(
      "ALTER TABLE project DROP CONSTRAINT project_customer_id_ref_fk",
    );
    const refused = await crossTenant();
    await refused(projectKey);
  });

  it("sees every row when it upgrades tables without reference columns", async () => {
    const statements = await withoutReferences();
    const refused = await crossTenant();
    await refused(statements);
  });

  it("names a new column that the rows have no value for", async () => {
    const before = await snapshot();
    const added = 'ALTER TABLE "customer" ADD COLUMN "phone" text NOT NULL;';
    const outcome = await push(project([added]), true, address);
    expect(outcome.exitCode).toBe(1);
    const said = outcome.err.join("\n");
    expect(said).toContain("customer.phone: add it without NOT NULL");
    expect(said).not.toContain("name-1");
    expect(await snapshot()).toBe(before);
  });

  it("upgrades them and keeps the rows", async () => {
    const statements = await withoutReferences();
    const count = () =>
      database.pool.query(
        "SELECT (SELECT count(*) FROM customer)::int AS c, (SELECT count(*) FROM project)::int AS p",
      );
    const outcome = await push(project(statements), true, address);
    expect(outcome.err).toEqual([]);
    expect((await count()).rows).toEqual([{ c: 2, p: 1 }]);
    const forced = await database.pool.query(
      "SELECT 1 FROM pg_class WHERE relrowsecurity AND NOT relforcerowsecurity",
    );
    expect(forced.rowCount).toBe(0);
  });
});

describe("the plan inside the transaction", () => {
  it("has to equal the one made before it", async () => {
    await filled();
    const before = await snapshot();
    const outcome = await runOntologyPush(
      {
        trust: true,
        root: EXAMPLE,
        apply: true,
        env: { DATABASE_URL: database.url },
      },
      (...args) => {
        let plans = 0;
        return {
          ...project([])(...args),
          plan: async () => ({
            statementsToExecute: ++plans === 1 ? [] : [INDEX],
            hasDataLoss: false,
          }),
        };
      },
    );
    expect(outcome.exitCode).toBe(1);
    expect(outcome.err.join("\n")).toContain("changed while");
    expect(await snapshot()).toBe(before);
  });
});

// The plans were recorded with drizzle-kit 0.31.11: `pushSchema`, limited to
// the schema's tables, on the database this command had made from the example,
// once per change. PostgreSQL 16, 17 and 18 gave the same statements.
interface Change {
  entities?: string[];
  properties?: [string, string, object][];
  links?: [string, string, string][];
  statements: string[];
}

describe("a supported change to a schema that is there", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ontology-push-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** The example project with the change, its files generated. */
  async function changed(change: Change) {
    await fs.cp(EXAMPLE, dir, { recursive: true });
    const file = path.join(dir, "ontology.json");
    const ontology = JSON.parse(await fs.readFile(file, "utf8"));
    for (const name of change.entities ?? []) {
      ontology.entities.push({ ...ontology.entities[0], name });
    }
    for (const [name, key, property] of change.properties ?? []) {
      const entity = ontology.entities.find(
        (e: { name: string }) => e.name === name,
      );
      entity.properties = { ...entity.properties, [key]: property };
    }
    change.links?.forEach(([from, to, cardinality], i) => {
      const key = (name: string) =>
        cardinality === "one_to_one"
          ? ontology.entities.find((e: { name: string }) => e.name === name)
              .identity_keys[0]
          : "id";
      const join = { from_field: key(from), to_field: key(to) };
      ontology.links.push({
        name: `ADDED_${i}`,
        from,
        to,
        cardinality,
        join,
      });
    });
    await fs.writeFile(file, JSON.stringify(ontology));
    expect((await runOntologyGenerate({ root: dir })).exitCode).toBe(0);
    return dir;
  }

  it.each(Object.entries(CHANGES as unknown as Record<string, Change>))(
    "adds %s, and the database passes the check",
    async (_name, change) => {
      expect((await push(project(PLAN))).err).toEqual([]);
      const outcome = await runOntologyPush(
        {
          trust: true,
          root: await changed(change),
          apply: true,
          env: { DATABASE_URL: database.url },
        },
        project(change.statements),
      );
      expect(outcome.err).toEqual([]);
      expect(outcome.out.at(-1)).toBe("Applied and checked.");
    },
  );
});

describe("the push command", () => {
  const cli = `${REPO_ROOT}packages/sync/dist/cli.js`;

  it.each([
    [["--url=postgres://u:s3cret@h/db"]],
    [["postgres://u:s3cret@h/db"]],
    [["--url-env", "postgres://u:s3cret@h/db"]],
  ])("never repeats an address given as an argument: %s", (args) => {
    const run = spawnSync(
      process.execPath,
      [cli, "ontology", "push", "--root", EXAMPLE, ...args],
      { encoding: "utf8" },
    );
    expect(run.status).toBe(2);
    expect(`${run.stdout}${run.stderr}`.length).toBeGreaterThan(0);
    expect(`${run.stdout}${run.stderr}`).not.toContain("s3cret");
  });

  it("is listed with its options", () => {
    const help = execFileSync(
      process.execPath,
      [cli, "ontology", "push", "--help"],
      { encoding: "utf8" },
    );
    expect(help).toContain("--apply");
    expect(help).toContain("--trust");
    expect(help.length).toBeGreaterThan(0);
    expect(help).not.toContain("--force");
  });
});
