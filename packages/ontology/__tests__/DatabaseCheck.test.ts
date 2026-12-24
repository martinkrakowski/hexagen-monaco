// The generated verify.ts without a database: it passes only on an answer it
// knows.

import { describe, expect, it } from "vitest";
import {
  assertDatabaseReady,
  DatabaseNotReadyError,
} from "./fixtures/example/generated/verify.js";

const UNKNOWN =
  "the database catalog: the answer is not one the check knows; the check did not pass";
const report = (value: unknown) => async () => [
  { report: JSON.stringify(value) },
];
const role = { superuser: false, bypass: false };
const settings = ["app.role", "app.tenant_id"].map((name) => ({
  name,
  set: false,
  defaults: [],
}));
const tables = ["customer", "project", "customer_project"].map((name) => ({
  name,
  kind: "r",
  enabled: true,
  forced: true,
  columns: [],
  constraints: [],
  policies: [],
}));

describe("assertDatabaseReady", () => {
  it.each([
    ["no rows", async () => []],
    ["no rows array", async () => undefined as never],
    ["no report", async () => [{}]],
    ["text that is not JSON", async () => [{ report: "{" }]],
    ["no roles", report({ roles: [], settings, tables })],
    [
      "settings without their defaults",
      report({
        roles: [role],
        settings: settings.map(({ name }) => ({ name, set: false })),
        tables,
      }),
    ],
    ["no tables", report({ roles: [role], settings })],
    ["no settings", report({ roles: [role], tables })],
    ["a setting less", report({ roles: [role], settings: [], tables })],
    [
      "a table less",
      report({ roles: [role], settings, tables: tables.slice(1) }),
    ],
    [
      "columns that are no list",
      report({
        roles: [role],
        settings,
        tables: tables.map((table) => ({ ...table, columns: null })),
      }),
    ],
  ])("refuses an answer with %s", async (_case, query) => {
    await expect(assertDatabaseReady(query)).rejects.toMatchObject({
      findings: [UNKNOWN],
    });
  });

  it("refuses two rows, though each would be read", async () => {
    const one = await report({ roles: [role], settings, tables })();
    const two = async () => [...one, ...one];
    await expect(assertDatabaseReady(two)).rejects.toMatchObject({
      findings: [UNKNOWN],
    });
  });

  it("refuses a query that fails, without the driver's message", async () => {
    const failing = () => Promise.reject(new Error("postgres://user:pw@host"));
    const error = await assertDatabaseReady(failing).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseNotReadyError);
    expect(String((error as Error).message)).toBe(
      "the database is not ready:\n- the database catalog: it could not be read; the check did not pass",
    );
    expect((error as Error).cause).toBeUndefined();
  });

  it("refuses values it does not know", async () => {
    const odd = tables.map((table) => ({ ...table, enabled: "yes" }));
    const unsure = settings.map(({ name }) => ({ name, defaults: [] }));
    const error = await assertDatabaseReady(
      report({ roles: [{}], settings: unsure, tables: odd }),
    ).catch((e: unknown) => e as DatabaseNotReadyError);
    const { findings } = error as DatabaseNotReadyError;
    expect(findings[0]).toContain("the connected role");
    expect(findings.join()).toContain("app.tenant_id already has a value");
    expect(findings).toContain(
      "customer: row level security is not enabled; run rls.sql",
    );
  });

  it("reads the catalogs in one statement", async () => {
    const statements: string[] = [];
    await assertDatabaseReady(async (sql) => {
      statements.push(sql);
      return [];
    }).catch(() => undefined);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^WITH [^;]*$/);
  });
});
