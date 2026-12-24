import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderOntologyGenerate } from "../../../src/commands/ontology/index.js";
import { runOntologyGenerate } from "../../../src/commands/ontology/generate.js";
import { MAX_MANIFEST_BYTES } from "../../../src/commands/ontology/manifest-size.js";

// The real writers, with hooks before the write, between the writer's last
// check and the step that puts the file in place, and after the write.
type Hook = (() => Promise<void>) | undefined;
const race = vi.hoisted(() => ({
  before: undefined as Hook,
  gap: undefined as Hook,
  after: undefined as Hook,
}));
vi.mock("../../../src/commands/shared/sidecar-write.js", async (original) => {
  const real =
    await original<
      typeof import("../../../src/commands/shared/sidecar-write.js")
    >();
  const raced =
    (write: typeof real.writeFileReplace): typeof real.writeFileReplace =>
    async (target, text, guard) => {
      await race.before?.();
      let checks = 0;
      await write(target, text, async () => {
        await guard?.();
        checks += 1;
        if (checks === 2) await race.gap?.();
      });
      await race.after?.();
    };
  return {
    ...real,
    writeFileReplace: raced(real.writeFileReplace),
    writeFileExclusive: raced(real.writeFileExclusive),
  };
});

const COMMANDS = fileURLToPath(new URL("../../../src/", import.meta.url));
const OUT = "packages/db/src/generated";
const NAMES = ["contracts.ts", "rls.sql", "schema.ts", "verify.ts"];
const SOURCE = `schema_version: "1.0"
access:
  roles:
    owner: [general]
entities:
  - name: Customer
    bounded_context: intake
    sensitivity_group: general
    identity_keys: [email]
    provenance: [seed]
    properties:
      id: { type: uuid }
      email: { type: string }
links: []
kinetic_actions: []
`;

const manifest = (ontology: string): string => `system: acme-app
scope: acme
architecture: modular-monolith
${ontology}bounded_contexts:
  - name: intake
    type: core
    description: Intake
`;
const key = (source: string, outDir: string): string =>
  `ontology:\n  source: ${JSON.stringify(source)}\n  out_dir: ${JSON.stringify(outDir)}\n`;

let base: string;
let root: string;

async function put(rel: string, text: string): Promise<void> {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
const read = (rel: string): Promise<string> =>
  fs.readFile(path.join(root, rel), "utf8");
const list = (rel: string): Promise<string[] | null> =>
  fs.readdir(path.join(root, rel)).then(
    (names) => names.sort(),
    () => null,
  );

beforeEach(async () => {
  race.before = race.gap = race.after = undefined;
  base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-ontology-")),
  );
  root = path.join(base, "project");
  await put(
    ".architecture/manifest.yaml",
    manifest(key(".architecture/ontology.yaml", OUT)),
  );
  await put(".architecture/ontology.yaml", SOURCE);
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

describe("runOntologyGenerate", () => {
  it("creates the emitter's files, then reports them unchanged", async () => {
    const first = await runOntologyGenerate({ root });
    expect(first).toEqual({
      exitCode: 0,
      files: NAMES.map((name) => ({
        path: `${OUT}/${name}`,
        action: "create",
      })),
      refused: [],
      reason: null,
    });
    expect(await list(OUT)).toEqual(NAMES);
    expect(await read(`${OUT}/schema.ts`)).toContain('pgTable("customer"');

    const second = await runOntologyGenerate({ root });
    expect(second.files.map((file) => file.action)).toEqual(
      NAMES.map(() => "unchanged"),
    );
  });

  it("--dry-run lists the files and writes nothing", async () => {
    const outcome = await runOntologyGenerate({ root, dryRun: true });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.files).toHaveLength(NAMES.length);
    expect(await list("packages")).toBeNull();
    expect(renderOntologyGenerate(outcome, true).out).toEqual(
      NAMES.map((name) => `would create ${OUT}/${name}`),
    );
  });

  it("says when rls.sql has to run, after the files it wrote", async () => {
    const outcome = await runOntologyGenerate({ root });
    expect(renderOntologyGenerate(outcome, false).out).toEqual([
      ...NAMES.map((name) => `created ${OUT}/${name}`),
      "Run rls.sql after every push or migration, before the application uses the database.",
    ]);
  });

  it("updates a generated file that was changed and keeps files it does not own", async () => {
    await runOntologyGenerate({ root });
    const generated = await read(`${OUT}/schema.ts`);
    await put(`${OUT}/schema.ts`, `${generated}// edited\n`);
    await put(`${OUT}/mine.ts`, "export const mine = 1;\n");
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.files[2]).toEqual({
      path: `${OUT}/schema.ts`,
      action: "update",
    });
    expect(await read(`${OUT}/schema.ts`)).toBe(generated);
    expect(await list(OUT)).toEqual([
      "contracts.ts",
      "mine.ts",
      ...NAMES.slice(1),
    ]);
  });

  it("refuses a file without the generated comment and writes none of the others", async () => {
    await put(`${OUT}/schema.ts`, "export const mine = 1;\n");
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.refused.map((file) => file.path)).toEqual([
      `${OUT}/schema.ts`,
    ]);
    expect(await list(OUT)).toEqual(["schema.ts"]);
    expect(await read(`${OUT}/schema.ts`)).toBe("export const mine = 1;\n");
    expect(renderOntologyGenerate(outcome, false).err).toContain(
      "Nothing was written.",
    );
    // Nothing was written, so there is no rls.sql to run.
    expect(renderOntologyGenerate(outcome, false).out).toEqual([]);
  });

  it("--force replaces that file", async () => {
    await put(`${OUT}/schema.ts`, "export const mine = 1;\n");
    const outcome = await runOntologyGenerate({ root, force: true });
    expect(outcome.exitCode).toBe(0);
    expect(await read(`${OUT}/schema.ts`)).toContain('pgTable("customer"');
  });

  it("never replaces the ontology source, even with --force", async () => {
    await put(
      ".architecture/manifest.yaml",
      manifest(key("model/schema.ts", "model")),
    );
    await put("model/schema.ts", SOURCE);
    const outcome = await runOntologyGenerate({ root, force: true });
    expect(outcome.exitCode).toBe(1);
    expect(await read("model/schema.ts")).toBe(SOURCE);
  });

  it("knows the ontology source under another name", async () => {
    await fs.mkdir(path.join(root, OUT), { recursive: true });
    await fs.link(
      path.join(root, ".architecture/ontology.yaml"),
      path.join(root, OUT, "schema.ts"),
    );
    const outcome = await runOntologyGenerate({ root, force: true });
    expect(outcome.exitCode).toBe(1);
    expect(outcome.refused[0]?.reason).toBe("is the ontology source itself");
    expect(await read(`${OUT}/schema.ts`)).toBe(SOURCE);
  });

  it("could not run without the manifest key, and says which key", async () => {
    await put(".architecture/manifest.yaml", manifest(""));
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toContain("no `ontology` key");
  });

  it.skipIf(process.platform === "win32")(
    "refuses a FIFO in place of a generated file without waiting for a writer",
    async () => {
      await fs.mkdir(path.join(root, OUT), { recursive: true });
      execFileSync("mkfifo", [path.join(root, OUT, "schema.ts")]);
      const outcome = await runOntologyGenerate({ root, force: true });
      expect(outcome.exitCode).toBe(1);
      expect(outcome.refused).toEqual([
        {
          path: `${OUT}/schema.ts`,
          reason: "is not a readable regular file",
        },
      ]);
    },
  );

  it.each([
    ["missing", null, "MALFORMED_ONTOLOGY"],
    ["not YAML", "a: [", "MALFORMED_ONTOLOGY"],
    [
      "naming a context the manifest does not declare",
      SOURCE.replace("bounded_context: intake", "bounded_context: other"),
      "UNKNOWN_BOUNDED_CONTEXT",
    ],
  ])("reports a source that is %s with its code", async (_name, text, code) => {
    await fs.rm(path.join(root, ".architecture/ontology.yaml"));
    if (text !== null) await put(".architecture/ontology.yaml", text);
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toContain(`[${code}]`);
    expect(await list("packages")).toBeNull();
  });
});

describe("a change between the check and the write", () => {
  it("does not replace a file edited in between", async () => {
    await runOntologyGenerate({ root });
    await fs.appendFile(path.join(root, OUT, "schema.ts"), "// stale\n");
    race.before = () => put(`${OUT}/schema.ts`, "export const mine = 1;\n");
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toContain("changed while the command was running");
    expect(await read(`${OUT}/schema.ts`)).toBe("export const mine = 1;\n");
    expect(await list(OUT)).toEqual(NAMES);
  });

  it("does not replace a file that appeared in between", async () => {
    race.before = () => put(`${OUT}/contracts.ts`, "export const mine = 1;\n");
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(await read(`${OUT}/contracts.ts`)).toBe("export const mine = 1;\n");
  });

  it.each(["create", "update"])(
    "does not follow an out_dir that became a link before a %s",
    async (action) => {
      const outside = path.join(base, "outside");
      await fs.mkdir(outside);
      if (action === "update") {
        await runOntologyGenerate({ root });
        await fs.appendFile(path.join(root, OUT, "contracts.ts"), "// stale\n");
      }
      race.before = async () => {
        await fs.rm(path.join(root, OUT), { recursive: true, force: true });
        await fs.mkdir(path.dirname(path.join(root, OUT)), { recursive: true });
        await fs.symlink(outside, path.join(root, OUT), "junction");
      };
      const outcome = await runOntologyGenerate({ root });
      expect(outcome.exitCode).toBe(2);
      expect(outcome.reason).toContain("is a symbolic link");
      expect(await fs.readdir(outside)).toEqual([]);
    },
  );
});

describe("the check after each write", () => {
  it.each(["create", "update"])(
    "reports an out_dir swapped for a link just before a %s",
    async (action) => {
      const moved = path.join(base, "moved");
      if (action === "update") {
        await runOntologyGenerate({ root });
        await fs.appendFile(path.join(root, OUT, "contracts.ts"), "// stale\n");
      }
      // Moved, not removed: the writer's temp file is still found by its path.
      race.gap = async () => {
        await fs.rename(path.join(root, OUT), moved);
        await fs.symlink(moved, path.join(root, OUT), "junction");
      };
      const outcome = await runOntologyGenerate({ root });
      expect(outcome).toEqual({
        exitCode: 2,
        files: [],
        refused: [],
        reason: `${OUT}/contracts.ts failed the check after it was written: ${OUT} is a symbolic link`,
      });
    },
  );

  it.each([
    [
      "holds other content",
      () => put(`${OUT}/contracts.ts`, "export const mine = 1;\n"),
      "does not hold the generated content",
    ],
    ["is gone", () => fs.rm(path.join(root, OUT, "contracts.ts")), "ENOENT"],
    [
      "became a folder",
      async () => {
        await fs.rm(path.join(root, OUT, "contracts.ts"));
        await fs.mkdir(path.join(root, OUT, "contracts.ts"));
      },
      "is not a readable regular file",
    ],
  ])("stops when the file %s", async (_name, change, why) => {
    race.after = change;
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.files).toEqual([]);
    expect(outcome.reason).toContain(`${OUT}/contracts.ts failed the check`);
    expect(outcome.reason).toContain(why);
    expect(await list(OUT)).not.toContain("rls.sql");
  });
});

describe("the size of the manifest", () => {
  const FLAT = manifest(key(".architecture/ontology.yaml", OUT));
  const INDEX = `version: "2.0"\ndescription: Acme\n${FLAT}`.replace(
    /bounded_contexts:[^]*$/,
    "bounded_contexts:\n  - name: intake\n    file: contexts/intake.yaml\n",
  );
  const CONTEXT = "name: intake\ntype: core\ndescription: Intake\n";
  /** `text` with a trailing comment that makes it `bytes` long. */
  const padded = (text: string, bytes: number): string =>
    `${text}#${"x".repeat(bytes - text.length - 1)}`;

  it("accepts a manifest at the limit and refuses one byte more", async () => {
    await put(".architecture/manifest.yaml", padded(FLAT, MAX_MANIFEST_BYTES));
    expect((await runOntologyGenerate({ root })).exitCode).toBe(0);

    await fs.appendFile(path.join(root, ".architecture/manifest.yaml"), "x");
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toBe(
      "the manifest is too large: 4194305 bytes up to and including .architecture/manifest.yaml, the limit is 4194304",
    );
  });

  it("does not parse a manifest above the limit", async () => {
    await put(
      ".architecture/manifest.yaml",
      padded("a: [ # ", MAX_MANIFEST_BYTES + 1),
    );
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.reason).toContain("the manifest is too large");
  });

  it("counts the files an index manifest points to", async () => {
    const room = MAX_MANIFEST_BYTES - INDEX.length;
    await put(".architecture/manifest.yaml", INDEX);
    await put(".architecture/contexts/intake.yaml", padded(CONTEXT, room));
    expect((await runOntologyGenerate({ root })).exitCode).toBe(0);

    await fs.appendFile(
      path.join(root, ".architecture/contexts/intake.yaml"),
      "x",
    );
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toContain(
      "up to and including .architecture/contexts/intake.yaml",
    );
  });

  it("leaves a missing context file to the manifest loader", async () => {
    await put(".architecture/manifest.yaml", INDEX);
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toContain("Context file not found");
  });
});

describe("paths in the ontology key", () => {
  it.each([
    ["absolute", "/tmp/out"],
    ["climbing", "../outside"],
    ["climbing after a folder", "packages/../../outside"],
    ["backslashed", "..\\outside"],
    ["on a drive", "C:/out"],
    ["the root itself", "./"],
  ])("an out_dir that is %s is refused", async (_name, outDir) => {
    await put(
      ".architecture/manifest.yaml",
      manifest(key(".architecture/ontology.yaml", outDir)),
    );
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toMatch(/^ontology\.out_dir /);
    expect(await fs.readdir(base)).toEqual(["project"]);
  });

  it("a source outside the workspace is refused", async () => {
    await fs.writeFile(path.join(base, "ontology.yaml"), SOURCE);
    await put(
      ".architecture/manifest.yaml",
      manifest(key("../ontology.yaml", OUT)),
    );
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.exitCode).toBe(2);
    expect(outcome.reason).toMatch(/^ontology\.source /);
  });

  it("accepts ./ and a trailing slash", async () => {
    await put(
      ".architecture/manifest.yaml",
      manifest(key("./.architecture/ontology.yaml", `./${OUT}/`)),
    );
    const outcome = await runOntologyGenerate({ root });
    expect(outcome.files[0]?.path).toBe(`${OUT}/contracts.ts`);
  });

  it.each([
    ["out_dir", OUT, 2],
    ["a folder above out_dir", "packages/db", 2],
    ["a generated file", `${OUT}/schema.ts`, 1],
  ])(
    "a symbolic link at %s is refused, even with --force",
    async (_name, rel, code) => {
      const outside = path.join(base, "outside");
      await fs.mkdir(outside);
      await fs.writeFile(path.join(outside, "keep.txt"), "keep");
      const link = path.join(root, rel);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(outside, link, "junction");
      const outcome = await runOntologyGenerate({ root, force: true });
      expect(outcome.exitCode).toBe(code);
      expect(renderOntologyGenerate(outcome, false).err.join("\n")).toContain(
        "is a symbolic link",
      );
      expect(await fs.readdir(outside)).toEqual(["keep.txt"]);
    },
  );
});

describe("start-up cost", () => {
  it("only compiler.ts names @hexagen/ontology, and nothing imports it statically", async () => {
    const files = (
      await fs.readdir(COMMANDS, { recursive: true, withFileTypes: true })
    )
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => path.join(entry.parentPath, entry.name));
    const naming: string[] = [];
    for (const file of files) {
      const text = await fs.readFile(file, "utf8");
      if (/from "@hexagen\/ontology/.test(text))
        naming.push(path.basename(file));
      expect(text, file).not.toMatch(/from "[^"]*ontology\/compiler\.js"/);
      expect(text, file).not.toMatch(/from "\.\/compiler\.js"/);
    }
    expect(naming).toEqual(["compiler.ts"]);
  });
});
