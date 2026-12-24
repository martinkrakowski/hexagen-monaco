import assert from "node:assert";
import { describe, it, afterEach } from "vitest";
import {
  promises as fs,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { SyncEngine } from "../../src/sync-engine.js";
import { generateStubs } from "../../src/generators/stubs.js";
import { generateCrossContext } from "../../src/generators/cross-context.js";
import type { SyncFlags } from "../../src/config.js";
import type { Manifest } from "../../src/types/manifest.js";
import { createSpyLogger, messagesAt } from "../helpers/spy-logger.js";
import { makeConfig, makeReportSpy } from "../helpers/test-config.js";

/**
 * A port or adapter that a context declares and that the cross-context transport
 * emitter also writes must end up as one file with one export.
 */

interface Ctx {
  in?: readonly string[];
  out?: readonly string[];
  adapters?: readonly string[];
  useCases?: readonly string[];
}

function makeManifest(
  contexts: Record<string, Ctx>,
  edges: Array<Record<string, unknown>>,
  stubs: Record<string, unknown> = {},
): Manifest {
  return {
    system: "acme",
    scope: "acme",
    cross_context: edges,
    generator: {
      sync: {
        layers: {
          domain: { folder: "src/domain" },
          application: {
            folder: "src/application",
            subfolders: ["ports/in", "ports/out"],
          },
          infrastructure: {
            folder: "src/infrastructure",
            subfolders: ["adapters"],
          },
        },
        stubs: { enabled: true, ...stubs },
      },
    },
    bounded_contexts: [
      ...Object.entries(contexts).map(([name, c]) => ({
        name,
        type: "core",
        layers: {
          application: {
            use_cases: c.useCases ?? [],
            ports: {
              in: (c.in ?? []).map((p) => `${p}.in-port.ts`),
              out: (c.out ?? []).map((p) => `${p}.out-port.ts`),
            },
          },
          infrastructure: {
            adapters: (c.adapters ?? []).map((a) => `${a}.adapter.ts`),
          },
        },
      })),
      { name: "shared", type: "shared-kernel", layers: { domain: {} } },
    ],
  } as unknown as Manifest;
}

const network = (consumer: string, provider: string) => ({
  consumer,
  provider,
  transport: "network",
  operations: ["GetInvoice"],
  integrationPattern: "open-host",
});
const eventBus = (consumer: string, provider: string) => ({
  consumer,
  provider,
  transport: "event-bus",
  events: ["InvoiceIssued"],
  integrationPattern: "open-host",
});

const TRANSPORTS = [
  {
    port: "rest-controller",
    pascal: "RestController",
    context: "billing",
    dir: "in",
    edge: network,
  },
  {
    port: "external-service-client",
    pascal: "ExternalServiceClient",
    context: "orders",
    dir: "out",
    edge: network,
  },
  {
    port: "message-publisher",
    pascal: "MessagePublisher",
    context: "billing",
    dir: "out",
    edge: eventBus,
  },
  {
    port: "event-listener",
    pascal: "EventListener",
    context: "orders",
    dir: "in",
    edge: eventBus,
  },
] as const;

function diskIgnoresCase(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hexagen-case-"));
  try {
    writeFileSync(path.join(dir, "probe"), "");
    statSync(path.join(dir, "PROBE"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const ignoresCase = diskIgnoresCase();

let target: string | null = null;
afterEach(async () => {
  if (target) await fs.rm(target, { recursive: true, force: true });
  target = null;
});

async function newTarget(): Promise<string> {
  target = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-transport-"));
  return target;
}

async function sync(
  root: string,
  manifest: Manifest,
  flags: Partial<SyncFlags> = {},
): Promise<string[]> {
  const logger = createSpyLogger();
  const summary = await new SyncEngine(
    {
      dryRun: false,
      force: true,
      forceRoot: true,
      allowDirty: true,
      strict: false,
      mode: "external",
      logger,
      ...flags,
    },
    { targetRoot: root, manifest },
  ).run();
  assert.strictEqual(summary.errors, 0);
  return messagesAt(logger, "warn");
}

const src = (root: string, context: string, ...rest: string[]) =>
  path.join(root, "packages", context, "src", ...rest);
const portDir = (root: string, context: string, dir: string) =>
  src(root, context, "application", "ports", dir);
const adapterDir = (root: string, context: string) =>
  src(root, context, "infrastructure", "adapters");
const read = (file: string) => fs.readFile(file, "utf8");

/** Files in `dir` (barrel aside) that export `name`. */
async function exporters(dir: string, name: string): Promise<string[]> {
  const found: string[] = [];
  for (const file of (await fs.readdir(dir)).sort()) {
    if (file === "index.ts" || !file.endsWith(".ts")) continue;
    const text = await read(path.join(dir, file));
    if (new RegExp(`export (interface|class) ${name}\\b`).test(text)) {
      found.push(file);
    }
  }
  return found;
}

/** Type-check every generated package source, without installing anything. */
async function assertTypechecks(root: string): Promise<void> {
  const config = path.join(root, "tsconfig.check.json");
  await fs.writeFile(
    config,
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        baseUrl: ".",
        paths: { "@acme/*": ["packages/*/src/index.ts"] },
      },
      include: ["packages/*/src/**/*.ts"],
    }),
  );
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  try {
    execFileSync(process.execPath, [tsc, "-p", config], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (e) {
    assert.fail(
      `generated sources do not typecheck:\n${String((e as { stdout?: string }).stdout)}`,
    );
  }
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(root, file)] = await read(file);
  }
  return files;
}

describe("one file per transport port and adapter", () => {
  for (const t of TRANSPORTS) {
    it(`declared ${t.port} port: one file, one export, typechecks`, async () => {
      const root = await newTarget();
      const contexts: Record<string, Ctx> = { orders: {}, billing: {} };
      contexts[t.context] = { [t.dir]: [t.port] };
      await sync(root, makeManifest(contexts, [t.edge("orders", "billing")]));

      const dir = portDir(root, t.context, t.dir);
      assert.deepStrictEqual(await exporters(dir, `${t.pascal}Port`), [
        `${t.port}.${t.dir}-port.ts`,
      ]);
      const barrel = await read(path.join(dir, "index.ts"));
      assert.ok(!barrel.includes(t.pascal), barrel);
      await assertTypechecks(root);
    });

    it(`declared ${t.port} adapter: one file, one export, typechecks`, async () => {
      const root = await newTarget();
      const contexts: Record<string, Ctx> = { orders: {}, billing: {} };
      contexts[t.context] = { adapters: [t.port] };
      await sync(root, makeManifest(contexts, [t.edge("orders", "billing")]));

      assert.deepStrictEqual(
        await exporters(adapterDir(root, t.context), `${t.pascal}Adapter`),
        [`${t.port}.adapter.ts`],
      );
      await assertTypechecks(root);
    });
  }

  it("skips only in the context that has the clash", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        {
          orders: {},
          billing: { in: ["rest-controller"] },
          reports: { in: ["rest-controller"] },
        },
        [network("orders", "billing")],
      ),
    );
    assert.deepStrictEqual(
      await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
      ["rest-controller.in-port.ts"],
    );
    assert.deepStrictEqual(
      await exporters(portDir(root, "reports", "in"), "RestControllerPort"),
      ["RestController.in-port.ts"],
    );
    await assertTypechecks(root);
  });

  it("handles a context that is both provider and consumer", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        {
          orders: {},
          billing: {
            in: ["rest-controller"],
            out: ["external-service-client"],
          },
          tax: {},
        },
        [network("orders", "billing"), network("billing", "tax")],
      ),
    );
    assert.deepStrictEqual(
      await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
      ["rest-controller.in-port.ts"],
    );
    assert.deepStrictEqual(
      await exporters(
        portDir(root, "billing", "out"),
        "ExternalServiceClientPort",
      ),
      ["external-service-client.out-port.ts"],
    );
    await assertTypechecks(root);
  });

  it("compares exported names, so custom naming does not bring the file back", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        { orders: {}, billing: { in: ["rest-controller"] } },
        [network("orders", "billing")],
        { naming: { inPort: "driving/{name}.in-port.ts" } },
      ),
    );
    assert.deepStrictEqual(
      await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
      ["rest-controller.in-port.ts"],
    );
    await assert.rejects(
      fs.access(path.join(portDir(root, "billing", "in"), "driving")),
    );
    await assertTypechecks(root);
  });

  it("still writes a custom port template that exports another name", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        { orders: {}, billing: { in: ["rest-controller"] } },
        [network("orders", "billing")],
        { templates: { inPort: "export interface {name}Driving {}\n" } },
      ),
    );
    assert.deepStrictEqual(
      await fs.readdir(portDir(root, "billing", "in")).then((f) => f.sort()),
      [
        ".gitkeep",
        "RestController.in-port.ts",
        "index.ts",
        "rest-controller.in-port.ts",
      ],
    );
    await assertTypechecks(root);
  });

  it("writes the declared stub when the edge is rejected for an unsafe name", async () => {
    const root = await newTarget();
    const manifest = makeManifest({ billing: { in: ["rest-controller"] } }, [
      network("../orders", "billing"),
    ]);
    const config = makeConfig(root, manifest, { logger: createSpyLogger() });
    await generateStubs(
      path.join(root, "packages", "billing"),
      "billing",
      config,
    );
    await generateCrossContext(config);
    assert.deepStrictEqual(
      await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
      ["RestController.in-port.ts"],
    );
  });

  it("points a declared adapter and a later use case at the transport port", async () => {
    const root = await newTarget();
    const contexts = (useCases: string[]): Record<string, Ctx> => ({
      orders: {},
      billing: {
        in: ["charge-card"],
        out: ["message-publisher"],
        adapters: ["message-publisher"],
        useCases,
      },
    });
    const edges = [eventBus("orders", "billing")];
    await sync(root, makeManifest(contexts([]), edges));
    const adapter = await read(
      path.join(adapterDir(root, "billing"), "MessagePublisher.adapter.ts"),
    );
    assert.match(
      adapter,
      /from '\.\.\/\.\.\/application\/ports\/out\/message-publisher\.out-port\.js'/,
    );
    assert.match(adapter, /publish\(event/);

    // The in-port now exists, so the new use case is derived from it and
    // injects the declared out-port.
    await sync(root, makeManifest(contexts(["charge-card"]), edges));
    const useCase = await read(
      src(
        root,
        "billing",
        "application",
        "use-cases",
        "ChargeCard.use-case.ts",
      ),
    );
    assert.match(
      useCase,
      /import type \{ MessagePublisherPort \} from '\.\.\/ports\/out\/message-publisher\.out-port\.js'/,
    );
    await assertTypechecks(root);
  });

  it("keeps both edited files of an already generated project and names them", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      {
        orders: {},
        billing: { in: ["rest-controller"], adapters: ["rest-controller"] },
      },
      [network("orders", "billing")],
    );
    await sync(root, manifest);
    const stub = path.join(
      portDir(root, "billing", "in"),
      "RestController.in-port.ts",
    );
    const adapterStub = path.join(
      adapterDir(root, "billing"),
      "RestController.adapter.ts",
    );
    const portText = "export interface RestControllerPort { mine(): void }\n";
    const adapterText = "export class RestControllerAdapter {}\n";
    await fs.writeFile(stub, portText);
    await fs.writeFile(adapterStub, adapterText);

    const warnings = await sync(root, manifest);

    assert.strictEqual(await read(stub), portText);
    assert.strictEqual(await read(adapterStub), adapterText);
    for (const [kept, emitted] of [
      ["RestController.in-port.ts", "rest-controller.in-port.ts"],
      ["RestController.adapter.ts", "rest-controller.adapter.ts"],
    ]) {
      assert.ok(
        warnings.some((w) => w.includes(kept) && w.includes(emitted)),
        warnings.join("\n"),
      );
    }
  });

  it("keeps new code on a declared stub that is already on disk", async () => {
    const root = await newTarget();
    const manifest = (useCases: string[]) =>
      makeManifest(
        {
          orders: {},
          billing: {
            in: ["charge-card"],
            out: ["message-publisher"],
            useCases,
          },
        },
        [eventBus("orders", "billing")],
      );
    await sync(root, manifest([]));
    const planted = path.join(
      portDir(root, "billing", "out"),
      "MessagePublisher.out-port.ts",
    );
    const text = "export interface MessagePublisherPort { mine(): void }\n";
    await fs.writeFile(planted, text);

    await sync(root, manifest(["charge-card"]));

    assert.strictEqual(await read(planted), text);

    assert.match(
      await read(
        src(
          root,
          "billing",
          "application",
          "use-cases",
          "ChargeCard.use-case.ts",
        ),
      ),
      /from '\.\.\/ports\/out\/MessagePublisher\.out-port\.js'/,
    );
  });

  it("changes nothing on a second sync", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      {
        orders: { out: ["external-service-client"] },
        billing: { in: ["rest-controller"], adapters: ["rest-controller"] },
      },
      [network("orders", "billing")],
    );
    await sync(root, manifest);
    const first = await snapshot(root);
    const warnings = await sync(root, manifest);
    assert.deepStrictEqual(await snapshot(root), first);
    assert.deepStrictEqual(
      warnings.filter((w) => w.includes("rest-controller")),
      [],
    );
  });

  it("says so when --only leaves the context without the port", async () => {
    const root = await newTarget();
    const warnings = await sync(
      root,
      makeManifest({ orders: {}, billing: { in: ["rest-controller"] } }, [
        network("orders", "billing"),
      ]),
      { only: ["packages/billing/src/application/ports/in/RestController.*"] },
    );
    await assert.rejects(
      fs.access(
        path.join(portDir(root, "billing", "in"), "RestController.in-port.ts"),
      ),
    );
    await assert.rejects(
      fs.access(
        path.join(portDir(root, "billing", "in"), "rest-controller.in-port.ts"),
      ),
    );
    assert.ok(
      warnings.some(
        (w) => w.includes("rest-controller.in-port.ts") && w.includes("--only"),
      ),
      warnings.join("\n"),
    );
  });

  it("names the port when --only leaves it out of an adapter's scope", async () => {
    const root = await newTarget();
    const warnings = await sync(
      root,
      makeManifest({ orders: {}, billing: { adapters: ["rest-controller"] } }, [
        network("orders", "billing"),
      ]),
      { only: ["packages/billing/src/infrastructure/adapters/**"] },
    );
    assert.ok(
      warnings.some((w) =>
        /while packages\/billing\/src\/application\/ports\/in\/rest-controller\.in-port\.ts is outside --only/.test(
          w.replaceAll("\\", "/"),
        ),
      ),
      warnings.join("\n"),
    );
  });

  for (const [layer, folder, declared] of [
    ["application", "src/app", { in: ["rest-controller"] }],
    ["infrastructure", "src/infra", { adapters: ["rest-controller"] }],
  ] as const) {
    it(`keeps the stub under ${folder}, which no barrel re-exports`, async () => {
      const root = await newTarget();
      const manifest = makeManifest(
        { orders: {}, billing: { ...declared, useCases: ["probe"] } },
        [network("orders", "billing")],
        {
          templates: {
            useCase:
              layer === "application"
                ? "import type { RestControllerPort } from '../ports/in/RestController.in-port.js';\nexport type {name}Probe = RestControllerPort;\n"
                : "export class {name}UseCase {}\n",
          },
        },
      );
      const layers = manifest.generator!.sync!.layers as Record<
        string,
        { folder: string }
      >;
      layers[layer]!.folder = folder;
      const stub =
        layer === "application"
          ? src(root, "billing", "app/ports/in/RestController.in-port.ts")
          : src(root, "billing", "infra/adapters/RestController.adapter.ts");

      // A new project, then the same one again.
      for (let run = 0; run < 2; run++) {
        const warnings = await sync(root, manifest);
        await fs.access(stub);
        assert.deepStrictEqual(
          warnings.filter((w) => w.includes("rest-controller")),
          [],
        );
      }
      await assertTypechecks(root);
    });
  }

  it("yields under a folder nested in a barrelled layer", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
    );
    (
      manifest.generator!.sync!.layers as { application: { folder: string } }
    ).application.folder = "src/application/core";
    await sync(root, manifest);
    await assert.rejects(
      fs.access(
        src(
          root,
          "billing",
          "application/core/ports/in/RestController.in-port.ts",
        ),
      ),
    );
    await assertTypechecks(root);
  });

  for (const [rewrite, flags] of [
    ["--force-root rewrites it", { forceRoot: true }],
    ["it is preserved", { forceRoot: false, force: false }],
  ] as const) {
    it(`derives a later adapter from the port as this run leaves it: ${rewrite}`, async () => {
      const root = await newTarget();
      const manifest = (operations: string[], adapters: string[]) =>
        makeManifest(
          {
            orders: { out: ["external-service-client"], adapters },
            billing: {},
          },
          [{ ...network("orders", "billing"), operations }],
        );
      await sync(root, manifest(["GetInvoice"], []));
      await sync(
        root,
        manifest(["GetInvoice", "VoidInvoice"], ["external-service-client"]),
        flags,
      );
      const adapter = await read(
        path.join(
          adapterDir(root, "orders"),
          "ExternalServiceClient.adapter.ts",
        ),
      );
      assert.strictEqual(adapter.includes("voidInvoice"), flags.forceRoot);
      assert.ok(adapter.includes("getInvoice"));
    });
  }

  it("warns about the exports a skipped template would have added", async () => {
    const root = await newTarget();
    const warnings = await sync(
      root,
      makeManifest(
        { orders: {}, billing: { in: ["rest-controller"] } },
        [network("orders", "billing")],
        {
          templates: {
            inPort:
              "export interface {name}Port {}\nexport type {name}Id = string;\n",
          },
        },
      ),
    );
    assert.ok(
      warnings.some((w) => w.includes("RestControllerId")),
      warnings.join("\n"),
    );
  });

  it("reads export lists when comparing names", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        { orders: {}, billing: { in: ["rest-controller"] } },
        [network("orders", "billing")],
        {
          templates: {
            inPort: "interface {name}Port {}\nexport type { {name}Port };\n",
          },
        },
      ),
    );
    assert.deepStrictEqual(
      await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
      ["rest-controller.in-port.ts"],
    );
    await assertTypechecks(root);
  });

  it("does not warn once the export in the older file has been renamed", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
    );
    await sync(root, manifest);
    await fs.writeFile(
      path.join(portDir(root, "billing", "in"), "RestController.in-port.ts"),
      "export interface MyControllerPort {}\n",
    );
    const warnings = await sync(root, manifest);
    assert.deepStrictEqual(
      warnings.filter((w) => w.includes("RestController.in-port.ts")),
      [],
    );
    await assertTypechecks(root);
  });

  it("does not compare a stub that has the transport file's own path", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
      { naming: { inPort: "rest-controller.in-port.ts" } },
    );
    await sync(root, manifest);
    const warnings = await sync(root, manifest);
    assert.deepStrictEqual(
      warnings.filter((w) => w.includes("export the same name")),
      [],
    );
  });

  it("derives a new use case from the transport in-port already there", async () => {
    const root = await newTarget();
    const manifest = (useCases: string[]) =>
      makeManifest(
        { orders: {}, billing: { in: ["rest-controller"], useCases } },
        [network("orders", "billing")],
      );
    await sync(root, manifest([]));
    await sync(root, manifest(["rest-controller"]));
    const useCase = await read(
      src(root, "billing", "application/use-cases/RestController.use-case.ts"),
    );
    assert.match(useCase, /implements RestControllerPort/);
    assert.match(useCase, /ports\/in\/rest-controller\.in-port\.js/);
  });

  it("matches by name an in-port that the manifest declares as an out-port", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest({ orders: {}, billing: { out: ["rest-controller"] } }, [
        network("orders", "billing"),
      ]),
    );
    await assert.rejects(
      fs.access(
        path.join(
          portDir(root, "billing", "out"),
          "RestController.out-port.ts",
        ),
      ),
    );
    await assertTypechecks(root);
  });

  it("warns about an edge with an unsafe name", async () => {
    const root = await newTarget();
    const logger = createSpyLogger();
    await generateCrossContext(
      makeConfig(
        root,
        makeManifest({ billing: {} }, [network("../orders", "billing")]),
        { logger },
      ),
    );
    assert.ok(
      messagesAt(logger, "warn").some((w) => w.includes("unsafe context name")),
    );
  });

  it("keeps the stub in a folder the barrels leave out", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
      { naming: { inPort: "mocks/{name}.in-port.ts" } },
    );
    const stub = path.join(
      portDir(root, "billing", "in"),
      "mocks",
      "RestController.in-port.ts",
    );
    // A new project, then the same one again.
    for (let run = 0; run < 2; run++) {
      const warnings = await sync(root, manifest);
      await fs.access(stub);
      assert.deepStrictEqual(
        warnings.filter((w) => w.includes("RestController")),
        [],
      );
    }
    await assertTypechecks(root);
  });

  const respelled = {
    naming: { inPort: "Rest-Controller.in-port.ts" },
  };
  const respelledManifest = () =>
    makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
      respelled,
    );
  const sameName = (warnings: string[]) =>
    warnings.filter((w) => w.includes("export the same name"));

  it.skipIf(!ignoresCase)(
    "takes another spelling of the transport file for that file (needs a case-insensitive disk)",
    async () => {
      const root = await newTarget();
      await sync(root, respelledManifest());
      const warnings = await sync(root, respelledManifest());

      assert.deepStrictEqual(sameName(warnings), []);
      assert.deepStrictEqual(
        await exporters(portDir(root, "billing", "in"), "RestControllerPort"),
        (await fs.readdir(portDir(root, "billing", "in"))).filter((f) =>
          /^rest-controller\.in-port\.ts$/i.test(f),
        ),
      );
      // Not type-checked: the file keeps the override's spelling and the imports
      // use the transport's, which TypeScript rejects without this rule too.
    },
  );

  it.skipIf(ignoresCase)(
    "keeps two files that differ only in case as two (needs a case-sensitive disk)",
    async () => {
      const root = await newTarget();
      await sync(root, respelledManifest());
      const other = path.join(
        portDir(root, "billing", "in"),
        "Rest-Controller.in-port.ts",
      );
      const text = "export interface RestControllerPort {}\n";
      await fs.writeFile(other, text);

      const warnings = await sync(root, respelledManifest());

      assert.strictEqual(sameName(warnings).length, 1, warnings.join("\n"));
      assert.strictEqual(await read(other), text);
      await fs.access(
        path.join(portDir(root, "billing", "in"), "rest-controller.in-port.ts"),
      );
    },
  );

  it("does not derive an adapter from a port that --only leaves unwritten", async () => {
    const root = await newTarget();
    await sync(
      root,
      makeManifest(
        {
          orders: {},
          billing: {
            out: ["message-publisher"],
            adapters: ["message-publisher"],
          },
        },
        [eventBus("orders", "billing")],
        { templates: { adapter: "export class {name}Gateway {}\n" } },
      ),
      { only: ["packages/billing/src/infrastructure/adapters/**"] },
    );
    assert.strictEqual(
      await read(
        path.join(adapterDir(root, "billing"), "MessagePublisher.adapter.ts"),
      ),
      "export class MessagePublisherGateway {}\n",
    );
  });

  it("lists a kept duplicate stub as skipped", async () => {
    const root = await newTarget();
    const manifest = makeManifest(
      { orders: {}, billing: { in: ["rest-controller"] } },
      [network("orders", "billing")],
    );
    const dir = portDir(root, "billing", "in");
    const stub = path.join(dir, "RestController.in-port.ts");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(stub, "export interface RestControllerPort {}\n");
    const { report, calls } = makeReportSpy();

    const result = await generateStubs(
      path.join(root, "packages", "billing"),
      "billing",
      makeConfig(root, manifest),
      report,
    );

    assert.ok(result.skipped.includes(stub), result.skipped.join("\n"));
    assert.ok(calls.some((c) => c.type === "skipped" && c.target === stub));
  });
});
