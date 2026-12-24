// What `ontology push` takes from a project: its packages, in proven versions,
// run so that the planner can neither ask, print nor exit.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PushRefusal,
  loadProject,
} from "../../../src/commands/ontology/push-project.js";

let base: string;
beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "ontology-push-"));
});
afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

/** A project folder with stand-ins for its three packages. */
async function project(kit = "0.31.11", orm = "0.45.4", pg = "8.16.0") {
  const write = async (file: string, content: string) => {
    const target = path.join(base, "node_modules", file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  };
  const manifest = (name: string, version: string, extra = "") =>
    write(
      `${name}/package.json`,
      `{"name":"${name}","version":"${version}"${extra}}`,
    );
  await manifest("drizzle-kit", kit);
  await manifest("drizzle-orm", orm);
  await manifest("pg", pg, ',"main":"index.js"');
  await write("pg/index.js", "exports.Client = class {};");
  await write("drizzle-orm/index.js", "exports.value = 'from the project';");
  await write(
    "drizzle-orm/node-postgres.js",
    "exports.drizzle = (client) => client;",
  );
  await write(
    "drizzle-kit/api.js",
    `exports.pushSchema = async (schema, db) => {
       if (schema.mode === "lost") await db.query("x").catch(() => process.exit(1));
       console.log("chatter"); process.stdout.write("more");
       if (schema.mode === "exit") process.exit(3);
       if (process.stdin.isTTY || process.stdout.isTTY) throw new Error("asked");
       return { statementsToExecute: [schema.mode, schema.seen], hasDataLoss: false };
     };`,
  );
}
const schema = (mode: string) =>
  `import { value } from "drizzle-orm";\nexport const seen = value;\nexport const mode = "${mode}";\n`;

describe("loadProject", () => {
  it.each([
    ["0.31.10", "0.45.4", "8.16.0", "drizzle-kit 0.31.11"],
    ["1.0.0-rc.6", "0.45.4", "8.16.0", "drizzle-kit 0.31.11"],
    ["0.31.11", "0.44.0", "8.16.0", "drizzle-orm 0.45.4"],
    ["0.31.11", "0.45.4", "9.0.0", "pg 8"],
  ])("refuses kit %s, orm %s, pg %s", async (kit, orm, pg, wanted) => {
    await project(kit, orm, pg);
    expect(() => loadProject(base, schema("ok"), [])).toThrow(wanted);
  });

  it("refuses a project without the packages", () => {
    expect(() => loadProject(base, schema("ok"), [])).toThrow(PushRefusal);
    expect(() => loadProject(base, schema("ok"), [])).toThrow("not installed");
  });

  it("plans with the project's packages, quietly and without a terminal", async () => {
    await project();
    const { stdin, stdout } = process;
    const before = { write: stdout.write, in: stdin.isTTY, out: stdout.isTTY };
    const written = vi.fn(() => true);
    stdin.isTTY = stdout.isTTY = true;
    stdout.write = written;
    try {
      const plan = await loadProject(base, schema("ok"), []).plan({} as never);
      expect(plan.statementsToExecute).toEqual(["ok", "from the project"]);
      expect(written).not.toHaveBeenCalled();
      expect([stdout.write, stdin.isTTY, stdout.isTTY]).toEqual([
        written,
        true,
        true,
      ]);
    } finally {
      stdout.write = before.write;
      stdin.isTTY = before.in;
      stdout.isTTY = before.out;
    }
  });

  it("reports the failed query when the planner gives up on it", async () => {
    await project();
    const lost = Object.assign(new Error("gone"), { code: "57P01" });
    const client = { query: async () => Promise.reject(lost) };
    await expect(
      loadProject(base, schema("lost"), []).plan(client as never),
    ).rejects.toBe(lost);
  });

  it("does not let the planner end the process", async () => {
    await project();
    const exit = process.exit;
    await expect(
      loadProject(base, schema("exit"), []).plan({} as never),
    ).rejects.toThrow("the planner tried to end the process");
    expect(process.exit).toBe(exit);
  });
});
