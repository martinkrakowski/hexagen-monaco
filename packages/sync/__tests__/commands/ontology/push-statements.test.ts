// The allow-list of `ontology push`: whole statements of known kinds on the
// schema's own tables; everything else is refused.

import { describe, expect, it } from "vitest";
import { checkPlan } from "../../../src/commands/ontology/push-statements.js";

const KNOWN = {
  policies: new Map([
    ["customer", ["customer_tenant_isolation", "customer_role_read"]],
    ["project", ["project_tenant_isolation", "project_role_read"]],
  ]),
  enums: ["project_status_enum"],
};

const check = (statements: string[], hasDataLoss = false) =>
  checkPlan({ statementsToExecute: statements, hasDataLoss }, KNOWN);

const REF = "tenant_id::text || ':' || customer_id::text";
const fk = (tail: string) =>
  `ALTER TABLE "project" ADD CONSTRAINT "k" FOREIGN KEY ("customer_id") REFERENCES "public"."customer"("id") ${tail};`;

const ALLOWED = [
  `CREATE TYPE "public"."project_status_enum" AS ENUM('a;b', 'drop table', 'c''d');`,
  `CREATE TABLE "project" (\n\t"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,\n\t"status" "project_status_enum" NOT NULL,\n\t"size" double precision NOT NULL,\n\t"customer_id_ref" text GENERATED ALWAYS AS (${REF}) STORED,\n\tCONSTRAINT "project_tenant_ref_key" UNIQUE("tenant_ref")\n);\n`,
  `ALTER TABLE "project" ENABLE ROW LEVEL SECURITY;`,
  `ALTER TABLE "project" ADD COLUMN "customer_id_ref" text GENERATED ALWAYS AS (${REF}) STORED;`,
  `ALTER TABLE "project" ADD COLUMN "code" text NOT NULL;`,
  `ALTER TABLE "project" ADD CONSTRAINT "project_tenant_ref_key" UNIQUE("tenant_ref");`,
  fk("ON DELETE no action ON UPDATE no action"),
  `CREATE UNIQUE INDEX "i" ON "project" USING btree ("tenant_id","code");`,
  `CREATE POLICY "project_tenant_isolation" ON "project" AS RESTRICTIVE FOR ALL TO public;`,
  `CREATE POLICY "project_role_read" ON "project" AS PERMISSIVE FOR SELECT TO public;`,
  `DROP POLICY "project_role_read" ON "project" CASCADE;`,
  `ALTER TABLE "project" ALTER COLUMN "customer_id" SET NOT NULL;`,
];

describe("checkPlan", () => {
  it.each(ALLOWED)("allows %s", (statement) => {
    expect(check([statement])).toEqual({ ordered: [statement], refused: [] });
  });

  it.each([
    'truncate table "project" cascade;',
    'TRUNCATE "project";',
    'DROP TABLE "project" CASCADE;',
    'ALTER TABLE "project" DROP COLUMN "code";',
    'ALTER TABLE "project" ALTER COLUMN "code" SET DATA TYPE uuid;',
    'ALTER TABLE "project" ALTER COLUMN "code" DROP NOT NULL;',
    'ALTER TABLE "project" ALTER COLUMN "code" SET DEFAULT \'x\';',
    'ALTER TABLE "other" ALTER COLUMN "code" SET NOT NULL;',
    'ALTER TABLE "project" DROP CONSTRAINT "k";',
    'DROP INDEX "i";',
    'DROP TYPE "public"."project_status_enum";',
    'DROP SEQUENCE "public"."mine_id_seq";',
    'ALTER TABLE "project" DISABLE ROW LEVEL SECURITY;',
    'DROP POLICY "own" ON "project" CASCADE;',
    'DROP POLICY "customer_role_read" ON "project" CASCADE;',
    'CREATE POLICY "own" ON "project" AS PERMISSIVE FOR ALL TO public;',
    'CREATE POLICY "project_role_read" ON "project" AS PERMISSIVE FOR SELECT TO public USING (true);',
    'CREATE POLICY "own" ON "project" AS PERMISSIVE FOR SELECT TO public;',
    'ALTER TABLE "project" ADD CONSTRAINT "k" FOREIGN KEY ("c") REFERENCES "public"."other"("id") ON DELETE no action ON UPDATE no action;',
    fk("ON DELETE set null ON UPDATE no action"),
    fk("ON DELETE cascade ON UPDATE no action"),
    fk("ON DELETE no action ON UPDATE cascade"),
    fk("ON DELETE no action ON UPDATE no action NOT VALID"),
    'ALTER TABLE "other" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "project" ADD COLUMN "a" text, DROP COLUMN "code";',
    'ALTER TABLE "project" ADD COLUMN "a" text; DROP TABLE "project";',
    'ALTER TABLE "project" ADD COLUMN "a" text DEFAULT pg_read_file(\'x\');',
    'ALTER TABLE "project" ADD COLUMN "a" "other_enum";',
    'CREATE TABLE "project" (\n\t"a" text\n); DROP TABLE "customer";',
    'CREATE TABLE "project" (\n\t"a" text\n) INHERITS ("customer");',
    'CREATE TYPE "public"."project_status_enum" AS ENUM(\'a\'); DROP TABLE x;',
    'ALTER TYPE "public"."project_status_enum" ADD VALUE \'x\';',
    'DROP TABLE "project";\nALTER TABLE "project" ENABLE ROW LEVEL SECURITY;',
    'CREATE TABLE "other" (\n\t"a" text\n);',
    'ALTER TABLE "other" ADD COLUMN "a" text;',
    'CREATE UNIQUE INDEX "i" ON "other" USING btree ("a");',
    'CREATE TYPE "public"."other_enum" AS ENUM(\'a\');',
    "",
  ])("refuses %s", (statement) => {
    expect(check([statement])).toEqual({
      ordered: [],
      refused: [statement],
    });
  });

  it("refuses a plan that reports data loss, whatever it holds", () => {
    expect(check([ALLOWED[2]!], true).refused).toEqual([
      "the plan reports data loss",
    ]);
  });

  it("runs unique constraints before the keys that need them", () => {
    const [type, table, enable, , add, unique, key, index, create, , drop] =
      ALLOWED as string[];
    const { ordered } = check([
      key!,
      create!,
      drop!,
      index!,
      unique!,
      enable!,
      add!,
      table!,
      type!,
    ]);
    expect(ordered).toEqual([
      type,
      table,
      add,
      index,
      unique,
      key,
      enable,
      drop,
      create,
    ]);
  });

  // schema.ts declares a reference column before its link column, and
  // drizzle-kit adds them in that order.
  it("adds the columns a reference column reads before it", () => {
    const add = (table: string, column: string, rest: string) =>
      `ALTER TABLE "${table}" ADD COLUMN "${column}" ${rest};`;
    const stored = (from: string) =>
      `text GENERATED ALWAYS AS (tenant_id::text || ':' || ${from}::text) STORED`;
    const plan = [
      add("project", "customer_id_ref", stored("customer_id")),
      add("project", "customer_id", "uuid NOT NULL"),
      add("customer", "project_id_ref", stored("project_id")),
      add("customer", "project_id", "uuid NOT NULL"),
    ];
    expect(check(plan).ordered).toEqual([plan[1], plan[3], plan[0], plan[2]]);
  });

  it("orders the plan of a new one-to-one link, however it arrives", () => {
    const table = 'ALTER TABLE "project"';
    const column = `${table} ADD COLUMN "customer_id" uuid NOT NULL;`;
    const reference = `${table} ADD COLUMN "customer_id_ref" text GENERATED ALWAYS AS (${REF}) STORED;`;
    const index = `CREATE UNIQUE INDEX "project_tenant_id_customer_id_key" ON "project" USING btree ("tenant_id","customer_id");`;
    const keys = [
      fk("ON DELETE no action ON UPDATE no action"),
      `${table} ADD CONSTRAINT "r" FOREIGN KEY ("customer_id_ref") REFERENCES "public"."customer"("tenant_ref") ON DELETE no action ON UPDATE no action;`,
    ];
    const ordered = [column, reference, index, ...keys];
    const shuffled = [keys[0]!, index, reference, keys[1]!, column];
    expect(check(shuffled)).toEqual({ ordered, refused: [] });
  });

  it("refuses a column name that holds more than a name", () => {
    const quoted = 'ALTER TABLE "project" ADD COLUMN "a GENERATED b" text;';
    expect(check([quoted]).refused).toEqual([quoted]);
  });
});
