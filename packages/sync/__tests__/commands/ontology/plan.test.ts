import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runOntologyPlan,
  type OntologyPlanOptions,
} from "../../../src/commands/ontology/plan.js";

// Records the git calls the command makes; they still run.
const calls = vi.hoisted(() => [] as string[][]);
const lazyFetch = vi.hoisted(() => new Set<string | undefined>());
vi.mock("../../../src/commands/report/exec-git.js", async (original) => {
  const real =
    await original<typeof import("../../../src/commands/report/exec-git.js")>();
  return {
    ...real,
    git: ((root, args, env) => {
      calls.push(args);
      lazyFetch.add(env?.GIT_NO_LAZY_FETCH);
      return real.git(root, args, env);
    }) as typeof real.git,
  };
});

// Runs a test's own step while the loader reads a folder.
const loading = vi.hoisted(() => ({
  run: undefined as ((folder: string) => Promise<void>) | undefined,
}));
vi.mock("../../../src/manifest-service.js", async (original) => {
  const real =
    await original<typeof import("../../../src/manifest-service.js")>();
  return {
    ...real,
    loadManifest: (async (root, ...rest) => {
      await loading.run?.(root);
      return real.loadManifest(root, ...rest);
    }) as typeof real.loadManifest,
  };
});

const SOURCE = ".architecture/ontology.yaml";
const MANIFEST = ".architecture/manifest.yaml";

const manifest = (context = "intake", source = SOURCE): string =>
  `system: acme-app
scope: acme
architecture: modular-monolith
description: Acme
ontology:
  source: ${source}
  out_dir: packages/db/src/generated
bounded_contexts:
  - name: ${context}
    type: core
    description: Intake
`;

interface Shape {
  context?: string;
  customer?: string;
  links?: string;
  actions?: string;
}
const entity = (name: string, context: string, properties: string): string =>
  `  - name: ${name}
    bounded_context: ${context}
    sensitivity_group: general
    identity_keys: []
    provenance: [seed]
    properties:
      id: { type: uuid }
${properties}`;
const ontology = ({
  context = "intake",
  customer = "      email: { type: string }\n",
  links = "links: []\n",
  actions = "kinetic_actions: []\n",
}: Shape = {}): string =>
  `schema_version: "1.0"
access:
  roles:
    owner: [general]
entities:
${entity("Customer", context, customer)}${entity("Invoice", context, "      total: { type: number }\n")}${links}${actions}`;

const link = (name: string, cardinality: string): string =>
  `links:
  - name: ${name}
    from: Invoice
    to: Customer
    cardinality: ${cardinality}
    join: { from_field: id, to_field: id }
    provenance: [seed]
`;

/** The environment without anything that points git somewhere else. */
const cleanEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  ),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(base, "no-config"),
});

let base: string;
let root: string;
let other: string;

const git = (...args: string[]): string =>
  execFileSync("git", args, {
    cwd: base,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 30_000,
  }).trim();

async function put(rel: string, text: string): Promise<void> {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
function commit(): void {
  git("add", "-A");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-qm",
    "v",
  );
}
/** Commit `before` as HEAD, then leave `after` in the working tree. */
async function versions(before: string, after: string): Promise<void> {
  await put(MANIFEST, manifest());
  await put(SOURCE, before);
  commit();
  await put(SOURCE, after);
}
const plan = (options: OntologyPlanOptions = { fromRef: "HEAD" }) =>
  runOntologyPlan({ root, ...options });

/** Every file of the working tree with its content. */
async function snapshot(dir = root): Promise<string[]> {
  const found: string[] = [];
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (item.name === ".git") continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) found.push(...(await snapshot(full)));
    else found.push(`${full}\n${await fs.readFile(full, "utf8")}`);
  }
  return found.sort();
}

beforeEach(async () => {
  calls.length = 0;
  lazyFetch.clear();
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  base = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "onto-plan-")),
  );
  root = base;
  git("init", "-q");
  git("config", "core.autocrlf", "false");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

describe("hexagen ontology plan", () => {
  it("no change exits 0 and says so", async () => {
    await versions(ontology(), ontology());
    const result = await plan();
    expect(result).toEqual({
      exitCode: 0,
      out: [
        "No change to the database, access rules, agent tools, actions or certified elements.",
      ],
      err: [],
    });
  });

  it("a new link lists its reference column, its key and its access rules", async () => {
    await versions(
      ontology(),
      ontology({ links: link("billedTo", "many_to_many") }),
    );
    const { exitCode, out, err } = await plan();
    expect({ exitCode, err }).toEqual({ exitCode: 0, err: [] });
    const text = out.join("\n");
    expect(text).toContain("add link billedTo: table invoice_customer");
    for (const part of [
      "columns invoice_id, invoice_id_ref, customer_id, customer_id_ref",
      "key invoice_customer.customer_id_ref -> customer.tenant_ref",
      "unique index",
      "added policy invoice_customer_role_read on invoice_customer",
      "added policy invoice_customer_tenant_isolation on invoice_customer",
      "locks the tables it points to",
      "Run rls.sql after every push or migration",
    ]) {
      expect(text).toContain(part);
    }
  });

  it("a new link on an existing table names the holder's columns", async () => {
    await versions(
      ontology(),
      ontology({ links: link("billedTo", "many_to_one") }),
    );
    const text = (await plan()).out.join("\n");
    expect(text).toContain("add link billedTo: table invoice");
    expect(text).toContain("columns customer_id, customer_id_ref");
    expect(text).toContain("key invoice.customer_id -> customer.id (");
    expect(text).toContain(
      "key invoice.customer_id_ref -> customer.tenant_ref (",
    );
    expect(text).not.toContain("unique index");
    expect(text).not.toContain("policy");
    expect(text).toContain("modified schema.ts");
    expect(text).not.toContain("migrations/");
  });

  it("lists added tables, columns, actions and what stops being certified", async () => {
    const action = (roles: string, approval: boolean): string =>
      `kinetic_actions:
  - name: sendReminder
    target: Customer
    bounded_context: intake
    allowed_roles: ${roles}
    requires_approval: ${approval}
    provenance: [seed]
    payload: { note: { type: "string" } }
    invariants: []
`;
    const certified = (text: string): string =>
      text.replace(
        "  - name: Customer\n",
        "  - name: Customer\n    certification_status: certified\n",
      );
    await versions(
      certified(ontology()),
      certified(
        ontology({
          customer:
            "      email: { type: string }\n      note: { type: string }\n",
          actions: action("[owner]", true),
        }),
      ),
    );
    const { exitCode, out, err } = await plan();
    expect({ exitCode, err }).toEqual({ exitCode: 0, err: [] });
    expect(out.join("\n")).toContain("add column customer.note");
    expect(out.join("\n")).toContain("added action sendReminder");
    expect(out.join("\n")).toMatch(/added kinetic tool \w+/);
    expect(out.join("\n")).toContain("entity Customer (changed)");
    expect(out.join("\n")).not.toContain("ACCESS EXCLUSIVE");
  });

  it("dropping a property is refused, exit 1, and writes no file", async () => {
    await versions(ontology(), ontology({ customer: "" }));
    const before = await snapshot();
    const { exitCode, out, err } = await plan();
    expect(exitCode).toBe(1);
    expect(out.join("\n")).toContain(
      "drop column customer.email (destructive)",
    );
    expect(err.join("\n")).toContain(
      "refused: the change drops or can lose data: drop_field:Customer.email",
    );
    expect(out.join("\n")).not.toContain("Run rls.sql");
    expect(await snapshot()).toEqual(before);
  });

  const state = (values: string): string =>
    ontology({
      customer: `      state: { type: enum, enum_values: ${values} }\n`,
    });
  const keyed = (keys: string, properties = "email"): string =>
    ontology({
      customer: `      ${properties}: { type: string }\n`,
    }).replace("identity_keys: []", `identity_keys: ${keys}`);
  const PUSH = "`hexagen ontology push`";
  const BY_HAND = "A change that a push refuses is made by hand";
  const RLS = "Run rls.sql";

  it.each([
    [
      "an added enum value",
      state("[a]"),
      state("[a, b]"),
      `${PUSH} does not run a new enum value in customer.state`,
    ],
    [
      "changed identity keys",
      keyed("[email]"),
      keyed("[id, email]"),
      `${PUSH} does not run the changed identity keys of customer`,
    ],
  ])("%s is named as one push does not run", async (_n, old, now, line) => {
    await versions(old, now);
    const { exitCode, out } = await plan();
    expect(exitCode).toBe(0);
    const said = out.filter((text) => text.includes(line));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(BY_HAND);
    expect(out.join("\n")).toContain(RLS);
  });

  it.each([
    [
      "a new column",
      ontology({ customer: "" }),
      ontology(),
      "new column customer.email",
    ],
    [
      "a new link",
      ontology(),
      ontology({ links: link("billedTo", "many_to_one") }),
      "new link billedTo",
    ],
    [
      "new identity keys",
      ontology(),
      keyed("[email]"),
      "new identity keys of customer",
    ],
  ])("%s says where push stops on rows", async (_n, old, now, what) => {
    await versions(old, now);
    const text = (await plan()).out.join("\n");
    expect(text).toContain(
      `Where a table already has rows, ${PUSH} can stop at ${what}`,
    );
    expect(text).not.toContain("does not run");
  });

  it("a change that push runs has no line about push", async () => {
    await versions(
      ontology(),
      ontology().replace("    owner: [general]\n", "$&    admin: [general]\n"),
    );
    const text = (await plan()).out.join("\n");
    expect(text).toContain(RLS);
    expect(text).not.toContain(PUSH);
  });

  it.each([
    [
      "a number id",
      (o: string) => o.replace("id: { type: uuid }", "id: { type: number }"),
      /\[UNSUPPORTED_TYPE\] entity "Customer" declares an id of type number/,
    ],
    [
      "a reserved name",
      (o: string) =>
        o.replace(
          "      total: { type: number }\n",
          "      total: { type: number }\n      tenant_ref: { type: string }\n",
        ),
      /reserved system column "tenant_ref"/,
    ],
    [
      "a change of type",
      (o: string) =>
        o.replace("email: { type: string }", "email: { type: boolean }"),
      /\[UNSUPPORTED_TYPE\] field "email"/,
    ],
  ])("%s is refused with the engine's words", async (_name, edit, expected) => {
    await versions(ontology(), edit(ontology()));
    const { exitCode, out, err } = await plan();
    expect(exitCode).toBe(1);
    expect(out).toEqual([]);
    expect(err.join("\n")).toMatch(expected);
  });

  it("an ontology that does not validate is exit 2 and names the version", async () => {
    await versions(ontology({ context: "nowhere" }), ontology());
    const old = await plan();
    expect(old.exitCode).toBe(2);
    expect(old.err[0]).toContain(
      `${SOURCE} at HEAD: [UNKNOWN_BOUNDED_CONTEXT]`,
    );
    await versions(ontology(), "entities: [");
    const now = await plan();
    expect(now.exitCode).toBe(2);
    expect(now.err[0]).toMatch(
      new RegExp(`^Ontology not planned: ${SOURCE}: `),
    );
  });

  it("--json prints the engine's JSON, the same bytes each time", async () => {
    await versions(ontology(), ontology({ customer: "" }));
    const first = await plan({ fromRef: "HEAD", json: true });
    expect(first.exitCode).toBe(1);
    expect(first.out).toHaveLength(1);
    expect(JSON.parse(first.out[0]!)).toMatchObject({
      schema_version: "1.0",
      status: "changed",
      consequences: [{ kind: "new_destructive_migration" }],
    });
    expect(await plan({ fromRef: "HEAD", json: true })).toEqual(first);
  });

  it("a ref that looks like an option is refused before git runs", async () => {
    await versions(ontology(), ontology());
    const result = await plan({ fromRef: "--output=x" });
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("may not start with");
    expect(calls).toEqual([]);
  });

  it("a ref that does not exist is exit 2 and names the ref", async () => {
    await versions(ontology(), ontology());
    const result = await plan({ fromRef: "no-such-branch" });
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("no-such-branch");
  });

  it("control characters of an argument or a name are not printed", async () => {
    await versions(
      ontology(),
      ontology({ links: link('"bad\\u001b[31mname"', "many_to_one") }),
    );
    const name = await plan();
    const ref = await plan({ fromRef: "x\u001b[31m\ny" });
    for (const result of [name, ref]) {
      expect(result.exitCode).toBe(2);
      expect(result.err.join("\n")).not.toContain("\u001b");
    }
    expect(ref.err).toHaveLength(1);
  });

  it.each([
    ["both", { fromRef: "HEAD", fromFile: "old.yaml" }],
    ["neither", {}],
  ])("--from-ref and --from-file: %s is exit 2", async (_name, options) => {
    const result = await plan(options);
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain(
      "exactly one of --from-ref and --from-file",
    );
  });

  it("a plan stopped as hostile input is exit 2, not refused", async () => {
    await versions(ontology(), ontology({ customer: "" }));
    const now = () => {
      throw new Error("no clock");
    };
    const result = await plan({ fromRef: "HEAD", now });
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("HOSTILE_INPUT");
  });

  it("a plan over the time budget is exit 2 with nothing listed", async () => {
    await versions(ontology(), ontology({ customer: "" }));
    let time = 0;
    const result = await plan({ fromRef: "HEAD", now: () => (time += 10_000) });
    expect(result.exitCode).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err[0]).toContain("could not be finished");
  });

  it("reads the manifest and the source path of that ref", async () => {
    // Since the ref the context was renamed and the source was moved.
    await put(MANIFEST, manifest("intake", "model/old.yaml"));
    await put("model/old.yaml", ontology());
    commit();
    await fs.rm(path.join(root, "model"), { recursive: true });
    await put(MANIFEST, manifest("sales"));
    await put(SOURCE, ontology({ context: "sales" }));
    const result = await plan();
    expect(result.err).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("reads the files a split manifest points to at the ref", async () => {
    const index = `${manifest().split("bounded_contexts:")[0]}version: "2.0"
bounded_contexts:
  - name: intake
    file: contexts/intake.yaml
`;
    await put(MANIFEST, index);
    await put(
      ".architecture/contexts/intake.yaml",
      "name: intake\ntype: core\ndescription: Intake\n",
    );
    await put(SOURCE, ontology());
    commit();
    await put(MANIFEST, manifest("intake"));
    await fs.rm(path.join(root, ".architecture/contexts"), { recursive: true });
    const result = await plan();
    expect(result.err).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("works for a project in a folder of the repository", async () => {
    root = path.join(base, "apps", "one");
    await versions(ontology(), ontology({ customer: "" }));
    expect((await plan()).exitCode).toBe(1);
  });

  it("a CRLF ontology file is valid on both sides", async () => {
    const crlf = ontology().replaceAll("\n", "\r\n");
    await versions(crlf, crlf);
    expect((await plan()).exitCode).toBe(0);
  });

  it("the old version is read without running a filter or text conversion", async () => {
    const marker = path.join(base, "ran");
    const script = path.join(base, "mark.cjs");
    await fs.writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");\nprocess.stdin.pipe(process.stdout);\n`,
    );
    const command = [process.execPath, script]
      .map((part) => `"${part.replaceAll("\\", "/")}"`)
      .join(" ");
    await versions(ontology(), ontology());
    await put(".gitattributes", "*.yaml filter=mark diff=mark\n");
    for (const key of [
      "filter.mark.smudge",
      "filter.mark.clean",
      "diff.mark.textconv",
    ]) {
      git("config", key, command);
    }
    // The setup is live: asked for it, git runs the program.
    git("cat-file", "--filters", `HEAD:${SOURCE}`);
    await fs.access(marker);
    await fs.rm(marker);
    expect((await plan()).exitCode).toBe(0);
    await expect(fs.access(marker)).rejects.toThrow();
  });

  it("lists no policy that stays as it was, also under a new name", async () => {
    await versions(
      ontology({ links: link("billedTo", "many_to_many") }),
      ontology({ links: link("paidBy", "many_to_many") }),
    );
    const { out } = await plan();
    expect(out.join("\n")).toContain("drops and creates the table");
    expect(out.join("\n")).not.toContain("policy ");
  });

  it("names the unique index that goes with a one-to-one link", async () => {
    await versions(
      ontology({ links: link("billedTo", "one_to_one") }).replaceAll(
        "identity_keys: []",
        "identity_keys: [id]",
      ),
      ontology()
        .replaceAll("identity_keys: []", "identity_keys: [id]")
        .replace(
          "type: number }\n",
          "type: number }\n      customer_id: { type: uuid }\n",
        ),
    );
    expect((await plan()).out.join("\n")).toContain("drop unique index ");
  });

  it("tells git not to fetch objects that are missing", async () => {
    await versions(ontology(), ontology());
    await plan();
    expect([...lazyFetch]).toEqual(["1"]);
    // Whatever a ref looks like, git reads it as no option.
    expect(calls[0]!.slice(-2)).toEqual(["--end-of-options", "HEAD^{commit}"]);
  });

  const blobReads = (): number =>
    calls.filter((args) => args.includes("blob")).length;

  it("an ontology over the limit at the ref is refused before it is read", async () => {
    await versions(`${ontology()}# ${"x".repeat(256 * 1024)}\n`, ontology());
    const result = await plan();
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain(`${SOURCE} at HEAD`);
    expect(result.err[0]).toContain("the limit is 262144");
    // Only the manifest was read.
    expect(blobReads()).toBe(1);
  });

  it("a manifest over the limit at the ref is refused before it is read", async () => {
    await put(MANIFEST, `${manifest()}# ${"x".repeat(4 * 1024 * 1024)}\n`);
    await put(SOURCE, ontology());
    commit();
    await put(MANIFEST, manifest());
    const result = await plan();
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("too large");
    expect(blobReads()).toBe(0);
  });

  it.each([
    ["leaves .architecture", "../../outside.yaml", "leaves .architecture"],
    ["is not there", "contexts/none.yaml", "Context file not found"],
    ["has a backslash", "contexts\\none.yaml", "leaves .architecture"],
    ["has a NUL", '"contexts/\\0.yaml"', "leaves .architecture"],
  ])(
    "a manifest at the ref that points to a file which %s is exit 2",
    async (_name, file, expected) => {
      await put(
        MANIFEST,
        `${manifest().split("bounded_contexts:")[0]}version: "2.0"
bounded_contexts:
  - name: intake
    file: ${file}
`,
      );
      await put(SOURCE, ontology());
      commit();
      await put(MANIFEST, manifest());
      const result = await plan();
      expect(result.exitCode).toBe(2);
      expect(result.err.join("\n")).toContain(expected);
      expect(result.err.join("\n")).not.toContain("hexagen-plan-");
    },
  );

  it("a source that is a link at the ref is refused", async () => {
    await versions(ontology(), ontology());
    // An index entry with the link mode needs no link on disk.
    const blob = git("rev-parse", `HEAD:${SOURCE}`);
    git("update-index", "--cacheinfo", `120000,${blob},${SOURCE}`);
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "link",
    );
    const result = await plan();
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("is not a regular file");
  });

  const INVOICE = entity(
    "Invoice",
    "intake",
    "      total: { type: number }\n",
  );
  /** Both entities have `id` as identity key, as a one-to-one link needs. */
  const keyedBoth = (links: string): string =>
    ontology({ links }).replaceAll("identity_keys: []", "identity_keys: [id]");
  const ref = "      customer_id: { type: uuid }\n";
  const invoiceWith = (properties: string, links = "links: []\n"): string =>
    ontology({ links }).replace(
      "      total: { type: number }\n",
      `      total: { type: number }\n${properties}`,
    );
  const billed = link("billedTo", "many_to_one");

  it.each([
    [
      "a renamed link",
      ontology({ links: billed }),
      ontology({ links: link("paidBy", "many_to_one") }),
      [
        "rename link billedTo -> paidBy: table invoice; the migration SQL drops and adds its columns",
      ],
      ["(destructive)", "does not run", "can stop at", "Run rls.sql", "ACCESS"],
    ],
    [
      "a renamed many-to-one link that becomes one-to-one",
      keyedBoth(billed),
      keyedBoth(link("paidBy", "one_to_one")),
      [
        "rename link billedTo -> paidBy: table invoice; the migration SQL drops and adds its columns",
        "add unique index ",
        "can stop at new unique index ",
      ],
      ["(destructive)", "drop column", "does not run", "no database change"],
    ],
    [
      "a renamed one-to-one link that becomes many-to-one",
      keyedBoth(link("billedTo", "one_to_one")),
      keyedBoth(link("paidBy", "many_to_one")),
      ["drop unique index ", "does not run the removal of unique index "],
      ["(destructive)", "drop column", "no database change"],
    ],
    [
      "a property that becomes a link",
      invoiceWith(ref),
      ontology({ links: billed }),
      [
        "column invoice.customer_id becomes link billedTo; the migration SQL drops and adds it",
        "add column invoice.customer_id_ref",
        "can stop at the keys of link billedTo",
        "ACCESS EXCLUSIVE",
      ],
      ["(destructive)", "drop column", "does not run", "new link", "No change"],
    ],
    [
      "a link that becomes a property",
      ontology({ links: billed }),
      invoiceWith(ref),
      [
        "column invoice.customer_id becomes a property, link billedTo goes; the migration SQL drops and adds it",
        "does not run the removal of link billedTo",
      ],
      ["(destructive)", "add column", "can stop at", "No change"],
    ],
    [
      "a property that becomes a one-to-one link",
      invoiceWith(ref).replaceAll("identity_keys: []", "identity_keys: [id]"),
      keyedBoth(link("billedTo", "one_to_one")),
      [
        "column invoice.customer_id becomes link billedTo; the migration SQL drops and adds it",
        "unique index ",
        "can stop at the keys of link billedTo, new unique index ",
        "ACCESS EXCLUSIVE",
      ],
      ["(destructive)", "drop column", "does not run", "No change"],
    ],
  ])(
    "%s says what the migration SQL drops",
    async (_name, old, now, present, absent) => {
      await versions(old, now);
      const { exitCode, out, err } = await plan();
      expect(exitCode).toBe(1);
      expect(err[0]).toContain("the change drops or can lose data: drop_");
      expect(err[0]).toContain(
        "`hexagen ontology push` keeps the values of invoice.customer_id.",
      );
      expect(err[0]).not.toContain("push` .");
      const text = out.join("\n");
      for (const part of present) expect(text).toContain(part);
      for (const part of absent) expect(text).not.toContain(part);
    },
  );

  const DROPPED = "`hexagen ontology push` refuses a dropped column";
  const LEFT = "`hexagen ontology push` leaves a removed table";

  it.each([
    [
      "a removed entity",
      ontology(),
      ontology().replace(INVOICE, ""),
      `${LEFT} (invoice) with its rows and policies.`,
      ["starts empty", "refuses"],
    ],
    [
      "a renamed entity",
      ontology(),
      ontology().replace("name: Invoice", "name: Bill"),
      `${LEFT} (invoice) with its rows and policies.`,
      ["refuses"],
    ],
    [
      "a removed many-to-many link",
      ontology({ links: link("billedTo", "many_to_many") }),
      ontology(),
      `${LEFT} (invoice_customer) with its rows and policies.`,
      ["refuses"],
    ],
    [
      "a removed link",
      ontology({ links: billed }),
      ontology(),
      `${DROPPED} (invoice.customer_id, invoice.customer_id_ref).`,
      ["removed table"],
    ],
    [
      "a property that becomes a link of another type",
      invoiceWith("      customer_id: { type: string }\n"),
      ontology({ links: billed }),
      "refuses a change of a column's type (invoice.customer_id).",
      ["dropped column", "rename"],
    ],
    [
      "a link that becomes a property of another type",
      ontology({ links: billed }),
      invoiceWith("      customer_id: { type: string }\n"),
      `${DROPPED} (invoice.customer_id_ref) and refuses a change of a column's type (invoice.customer_id).`,
      ["rename"],
    ],
    [
      "a renamed property",
      ontology(),
      ontology().replace("email: {", "mail: {"),
      `${DROPPED} (customer.email). If this is a rename, rename the column; its values stay.`,
      ["removed table"],
    ],
    [
      "a removed entity that holds a link",
      ontology({ links: billed }),
      ontology().replace(INVOICE, ""),
      `${LEFT} (invoice) with its rows and policies.`,
      ["refuses", "(invoice, invoice)"],
    ],
  ])("%s is refused with what push does", async (name, old, now, line, not) => {
    await versions(old, now);
    const { exitCode, out, err } = await plan();
    expect(exitCode).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(line);
    expect(err[0]).not.toContain("does not run it");
    for (const part of not) expect(err[0]).not.toContain(part);
    expect(out.join("\n")).not.toContain("Run rls.sql");
    expect(out.join("\n")).not.toContain("new column invoice.customer_id");
    if (name === "a renamed entity") {
      expect(err[0]).toContain("starts empty");
    }
    if (name.startsWith("a re") && name.includes("entity")) {
      expect(out.join("\n")).toContain("drop table invoice (destructive)");
    }
  });

  it("a renamed junction link says that push keeps its table", async () => {
    await versions(
      ontology({ links: link("billedTo", "many_to_many") }),
      ontology({ links: link("paidBy", "many_to_many") }),
    );
    const { err } = await plan();
    expect(err[0]).toContain(
      "push` keeps the values of invoice_customer. See the README.",
    );
  });

  it("a removed entity with an enum property says that push refuses", async () => {
    const stated = ontology().replace(
      "      total: { type: number }\n",
      "      state: { type: enum, enum_values: [open] }\n",
    );
    await versions(
      stated,
      stated.replace(
        entity(
          "Invoice",
          "intake",
          "      state: { type: enum, enum_values: [open] }\n",
        ),
        "",
      ),
    );
    const { exitCode, err } = await plan();
    expect(exitCode).toBe(1);
    expect(err[0]).toContain(
      "refuses the whole plan while the enum type of a removed table is there (invoice.state)",
    );
  });

  it("a name cannot colour, reorder or forge a line", async () => {
    const group = '"x\\u001b[31m\\u009b2J\\u202e\\r\\ny"';
    await versions(
      ontology(),
      ontology().replace("owner: [general]", `owner: [general, ${group}]`),
    );
    const { exitCode, out } = await plan();
    expect(exitCode).toBe(0);
    for (const line of out) expect(line).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}]/u);
    expect(out).toContain("Consequences:");
    expect(out.join("\n")).toContain(
      "  widened_access_group owner: role gains sensitivity groups: x?[31m?2J? y",
    );
    const json = (await plan({ fromRef: "HEAD", json: true })).out;
    expect(json).toHaveLength(1);
    expect(json[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}]/u);
    expect(JSON.parse(json[0]!).consequences[0].detail).toContain(
      "x\u001b[31m\u009b2J\u202e\r\ny",
    );
  });

  it("lists only the files that generate writes", async () => {
    await versions(ontology({ customer: "" }), ontology());
    const text = (await plan()).out.join("\n");
    expect(text).toContain("modified schema.ts");
    expect(text).toContain("modified read tool read_customer");
    expect(text).not.toContain(".json");
    expect(text).not.toContain("migrations/");
  });

  it("says nothing about rls.sql when no table or file changes", async () => {
    const certified = ontology().replace(
      "  - name: Customer\n",
      "  - name: Customer\n    certification_status: certified\n",
    );
    await versions(certified, ontology());
    const text = (await plan()).out.join("\n");
    expect(text).toContain("No longer certified:");
    expect(text).not.toContain("Run rls.sql");
  });

  it("--json says on stderr what push does not run", async () => {
    await versions(state("[a]"), state("[a, b]"));
    const { exitCode, out, err } = await plan({ fromRef: "HEAD", json: true });
    expect(exitCode).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain("\n");
    expect(err).toHaveLength(1);
    expect(err[0]).toContain(`${PUSH} does not run a new enum value`);
  });

  it("--json leaves what push can stop at out of stderr", async () => {
    await versions(
      ontology({ customer: "      state: { type: enum, enum_values: [a] }\n" }),
      ontology({
        customer:
          "      state: { type: enum, enum_values: [a, b] }\n      email: { type: string }\n",
      }),
    );
    expect((await plan()).out.join("\n")).toContain("can stop at");
    const { err } = await plan({ fromRef: "HEAD", json: true });
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("does not run a new enum value");
    expect(err[0]).not.toContain("can stop at");
  });

  it("a new link on a new table is not one push can stop at", async () => {
    const invoice = entity(
      "Invoice",
      "intake",
      "      total: { type: number }\n",
    );
    await versions(
      ontology().replace(invoice, ""),
      ontology({ links: link("billedTo", "many_to_one") }),
    );
    const text = (await plan()).out.join("\n");
    expect(text).toContain("add link billedTo");
    expect(text).not.toContain("can stop at");
  });

  /** A repository with a clean project at its top and a loss in a folder. */
  async function twoProjects(): Promise<string> {
    await put(MANIFEST, manifest());
    await put(SOURCE, ontology());
    root = path.join(base, "apps", "one");
    await versions(ontology(), ontology({ customer: "" }));
    return root;
  }

  it.each([
    ["absolute", () => ({ GIT_DIR: path.join(base, ".git") })],
    ["relative", () => ({ GIT_DIR: "../../.git" })],
    ["of another repository", () => ({ GIT_DIR: path.join(other, ".git") })],
    [
      "with a work tree and an index",
      () => ({
        GIT_DIR: path.join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: path.join(other, ".git", "index"),
        GIT_COMMON_DIR: path.join(other, ".git"),
        GIT_OBJECT_DIRECTORY: path.join(other, ".git", "objects"),
      }),
    ],
  ])("GIT_DIR %s does not move the project", async (_name, variables) => {
    const project = await twoProjects();
    other = await fs.mkdtemp(path.join(os.tmpdir(), "onto-plan-other-"));
    try {
      execFileSync("git", ["init", "-q"], {
        cwd: other,
        env: cleanEnv(),
        timeout: 30_000,
      });
      for (const [name, value] of Object.entries(variables())) {
        vi.stubEnv(name, value);
      }
      const { exitCode, out } = await runOntologyPlan({
        root: project,
        fromRef: "HEAD",
      });
      expect(exitCode).toBe(1);
      expect(out.join("\n")).toContain("drop column customer.email");
    } finally {
      await fs.rm(other, { recursive: true, force: true });
    }
  });

  it("says when git cannot be started", async () => {
    await versions(ontology(), ontology());
    vi.stubEnv("PATH", path.join(base, "no-programs"));
    const result = await plan();
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("git could not be started");
  });

  it("leaves no temporary folder", async () => {
    await versions(ontology(), ontology());
    const temporary = path.join(base, "temporary");
    await fs.mkdir(temporary);
    for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, temporary);
    expect(os.tmpdir()).toBe(temporary);
    expect((await plan()).exitCode).toBe(0);
    expect(await fs.readdir(temporary)).toEqual([]);
  });

  // A colon is no part of a file name on Windows.
  it.skipIf(process.platform === "win32")(
    "takes a source path that looks like pathspec magic as a name",
    async () => {
      await put(MANIFEST, manifest("intake", '":ontology.yaml"'));
      await put(":ontology.yaml", ontology());
      git("--literal-pathspecs", "add", "-A");
      commit();
      expect((await plan()).err).toEqual([]);
    },
  );

  it("a stop signal removes the temporary folder and is sent on", async () => {
    await versions(ontology(), ontology());
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    let left: unknown = "no folder seen";
    loading.run = async (folder) => {
      if (!path.basename(folder).startsWith("hexagen-plan-")) return;
      loading.run = undefined;
      // The command's own listener, called without sending a signal.
      (process.listeners("SIGHUP").at(-1) as NodeJS.SignalsListener)("SIGHUP");
      left = await fs.stat(folder).catch(() => "gone");
    };
    await plan();
    expect(left).toBe("gone");
    expect(kill).toHaveBeenCalledWith(process.pid, "SIGHUP");
    kill.mockRestore();
  });

  it("--from-file through a linked folder is refused", async () => {
    await put(MANIFEST, manifest());
    await put(SOURCE, ontology());
    await put("real/old.yaml", ontology());
    // A junction needs no special rights on Windows.
    const linked = path.join(root, "linked");
    await fs.symlink(path.join(root, "real"), linked, "junction");
    const result = await plan({ fromFile: path.join(linked, "old.yaml") });
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("--from-file refused");
  });

  it("limits the manifest and what it points to as a whole", async () => {
    const filler = `# ${"x".repeat(2.5 * 1024 * 1024)}\n`;
    await put(
      MANIFEST,
      `${manifest().split("bounded_contexts:")[0]}version: "2.0"
bounded_contexts:
  - name: intake
    file: contexts/a.yaml
  - name: sales
    file: contexts/b.yaml
`,
    );
    for (const name of ["a", "b"]) {
      await put(`.architecture/contexts/${name}.yaml`, filler);
    }
    await put(SOURCE, ontology());
    commit();
    await put(MANIFEST, manifest());
    const result = await plan();
    expect(result.exitCode).toBe(2);
    expect(result.err[0]).toContain("contexts/b.yaml, the limit is 4194304");
    expect(blobReads()).toBe(2);
  });

  it("--from-file compares with a file, under today's manifest", async () => {
    await put(MANIFEST, manifest());
    await put(SOURCE, ontology({ customer: "" }));
    await put("old.yaml", ontology());
    const result = await plan({
      fromFile: path.join(root, "old.yaml"),
    });
    expect(result.exitCode).toBe(1);
    expect(result.out.join("\n")).toContain("drop column customer.email");
    expect(calls).toEqual([]);
  });

  it.each([
    ["is missing", "none.yaml", "is not a readable regular file"],
    ["is a folder", ".", "is not a readable regular file"],
    ["is over the limit", "big.yaml", "is larger than 262144 bytes"],
    ["is a link", "linked.yaml", ""],
  ])("--from-file that %s is exit 2", async (_name, file, expected) => {
    await put(MANIFEST, manifest());
    await put(SOURCE, ontology());
    await put("big.yaml", `${ontology()}# ${"x".repeat(256 * 1024)}\n`);
    try {
      await fs.symlink(path.join(root, SOURCE), path.join(root, "linked.yaml"));
    } catch {
      // A Windows account may not create links; "none" then covers the case.
    }
    const result = await plan({ fromFile: path.join(root, file) });
    expect(result.exitCode).toBe(2);
    expect(result.out).toEqual([]);
    expect(result.err[0]).toContain("--from-file");
    expect(result.err[0]).toContain(expected);
  });
});
