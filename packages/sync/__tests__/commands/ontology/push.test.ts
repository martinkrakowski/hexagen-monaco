// `ontology push` without a database: what it refuses before it connects, and
// that the address is never printed.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runOntologyGenerate } from "../../../src/commands/ontology/generate.js";
import {
  runOntologyPush,
  type LoadProject,
} from "../../../src/commands/ontology/push.js";

const EXAMPLE = fileURLToPath(
  new URL("../../../../ontology/__tests__/fixtures/example/", import.meta.url),
);
const URL_TEXT = "postgres://user:s3cret@127.0.0.1:1/db";
const env = { DATABASE_URL: URL_TEXT };

let base: string;
beforeEach(async () => {
  // A copy with files generated here: a checkout may hold other line endings.
  base = await fs.mkdtemp(path.join(os.tmpdir(), "ontology-push-"));
  await fs.cp(EXAMPLE, base, { recursive: true });
  expect(await runOntologyGenerate({ root: base })).toMatchObject({
    exitCode: 0,
  });
});
afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const unreachable: LoadProject = () => ({
  connect: async () => {
    throw Object.assign(new Error(`cannot reach ${URL_TEXT}`), {
      code: "ECONNREFUSED",
    });
  },
  plan: async () => ({ statementsToExecute: [], hasDataLoss: false }),
});

describe("runOntologyPush before it connects", () => {
  it("says which variable is not set", async () => {
    const outcome = await runOntologyPush(
      { root: base, urlEnv: "APP_DB", env },
      unreachable,
    );
    expect(outcome).toEqual({
      exitCode: 2,
      out: [],
      err: ["APP_DB is not set"],
    });
  });

  it("does not repeat an address given where a name belongs", async () => {
    const outcome = await runOntologyPush(
      { root: base, urlEnv: URL_TEXT, env },
      unreachable,
    );
    expect(outcome.exitCode).toBe(2);
    expect(JSON.stringify(outcome)).not.toContain("s3cret");
  });

  it("refuses generated files that differ from the source", async () => {
    await fs.appendFile(path.join(base, "generated/rls.sql"), "-- edited\n");
    const outcome = await runOntologyPush({ root: base, env }, unreachable);
    expect(outcome.exitCode).toBe(2);
    expect(outcome.err[0]).toContain("hexagen ontology generate");
  });

  it("refuses files with other line endings until generate runs again", async () => {
    const file = path.join(base, "generated/schema.ts");
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, text.replaceAll("\n", "\r\n"));
    const before = await runOntologyPush({ root: base, env }, unreachable);
    expect(before.err[0]).toContain("hexagen ontology generate");
    expect(await fs.readFile(file, "utf8")).toContain("\r\n");

    await runOntologyGenerate({ root: base });
    const after = await runOntologyPush({ root: base, env }, unreachable);
    expect(after.err).toEqual([
      "could not connect to the database (ECONNREFUSED)",
    ]);
  });

  it("prints the code of a failed connection and nothing of the address", async () => {
    const outcome = await runOntologyPush({ root: base, env }, unreachable);
    expect(outcome).toEqual({
      exitCode: 2,
      out: [],
      err: ["could not connect to the database (ECONNREFUSED)"],
    });
  });
});
