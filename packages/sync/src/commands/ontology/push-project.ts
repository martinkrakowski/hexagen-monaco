// What `ontology push` takes from the project: its drizzle-kit, drizzle-orm
// and pg, in the versions the runner was proven with, and nothing of its own
// configuration. The drizzle-kit command is never run.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ts } from "ts-morph";
import type { PushPlan } from "./push-statements.js";

export interface PushClient {
  /** `command` is what the server answered, such as `COMMIT`. */
  query(sql: string): Promise<{ rows: unknown[]; command?: string }>;
  end(): Promise<void>;
}

export interface PushProject {
  connect(url: string): Promise<PushClient>;
  /** drizzle-kit's plan, read through `client`; runs no statement of it. */
  plan(client: PushClient): Promise<PushPlan>;
}

/** A reason the run cannot start; its message is safe to print. */
export class PushRefusal extends Error {}

const PACKAGES = [
  ["drizzle-kit", /^0\.31\.11$/, "drizzle-kit 0.31.11"],
  ["drizzle-orm", /^0\.45\.4$/, "drizzle-orm 0.45.4"],
  ["pg", /^8\./, "pg 8"],
] as const;

type Load = (id: string) => unknown;

/** Run a generated TypeScript file as CommonJS, resolving imports with `load`. */
export function evaluateGenerated(source: string, load: Load): unknown {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputText)(
    module,
    module.exports,
    load,
  );
  return module.exports;
}

/** The version of the package that `entry` resolved into. */
function versionOf(name: string, entry: string): string {
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(dir, "package.json"), "utf8"),
      ) as { name?: string; version?: string };
      if (manifest.name === name) return manifest.version ?? "unknown";
    } catch {
      // No readable package.json here; look further up.
    }
    if (path.dirname(dir) === dir) return "unknown";
  }
}

/** Run `work` so that the planner can neither ask, print nor exit. */
async function unattended<T>(work: () => Promise<T>): Promise<T> {
  const undo: (() => void)[] = [];
  const replace = (target: object, key: string, value: unknown) => {
    const before = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, {
      value,
      configurable: true,
      writable: true,
    });
    undo.push(() => {
      if (before) Object.defineProperty(target, key, before);
      else delete (target as Record<string, unknown>)[key];
    });
  };
  const silent = () => true;
  replace(process.stdin, "isTTY", false);
  replace(process.stdout, "isTTY", false);
  replace(process.stdout, "write", silent);
  replace(process.stderr, "write", silent);
  for (const method of ["log", "info", "warn", "error"]) {
    replace(console, method, silent);
  }
  replace(process, "exit", () => {
    throw new PushRefusal("the planner tried to end the process");
  });
  try {
    return await work();
  } finally {
    for (const step of undo.reverse()) step();
  }
}

/**
 * Load the packages as the folder `from` resolves them, and the schema whose
 * text is `schema`: the text just compared with the file on disk.
 */
export function loadProject(
  from: string,
  schema: string,
  tables: readonly string[],
): PushProject {
  const require = createRequire(path.join(from, "schema.ts"));
  for (const [name, accepted, wanted] of PACKAGES) {
    let entry: string;
    try {
      entry = require.resolve(name === "drizzle-kit" ? `${name}/api` : name);
    } catch {
      throw new PushRefusal(`${name} is not installed; install ${wanted}`);
    }
    const version = versionOf(name, entry);
    if (!accepted.test(version)) {
      throw new PushRefusal(`${name} ${version} is not proven; use ${wanted}`);
    }
  }
  const { Client } = require("pg") as {
    Client: new (config: { connectionString: string }) => PushClient & {
      connect(): Promise<void>;
      on(event: "error", listener: () => void): void;
    };
  };
  const { drizzle } = require("drizzle-orm/node-postgres") as {
    drizzle(client: PushClient): unknown;
  };
  const { pushSchema } = require("drizzle-kit/api") as {
    pushSchema(
      schema: unknown,
      db: unknown,
      schemas: string[],
      tables: string[],
    ): Promise<PushPlan>;
  };
  const exported = evaluateGenerated(schema, require);
  return {
    async connect(url) {
      const client = new Client({ connectionString: url });
      // A dropped connection fails the query in hand; it must not crash.
      client.on("error", () => {});
      await client.connect();
      return client;
    },
    async plan(client) {
      // drizzle-kit ends the process when a query of its own fails.
      let failure: unknown;
      const watched = Object.create(client, {
        query: {
          value: async (...args: unknown[]) => {
            try {
              return await Reflect.apply(client.query, client, args);
            } catch (error) {
              failure ??= error;
              throw error;
            }
          },
        },
      }) as PushClient;
      try {
        return await unattended(() =>
          pushSchema(exported, drizzle(watched), ["public"], [...tables]),
        );
      } catch (error) {
        throw failure ?? error;
      }
    },
  };
}
