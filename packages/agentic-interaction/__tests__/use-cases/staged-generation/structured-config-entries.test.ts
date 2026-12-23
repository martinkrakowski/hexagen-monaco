import { describe, it } from "vitest";
import assert from "node:assert/strict";
import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import {
  buildPreDefinedAdapterBindings,
  buildPreDefinedPortMap,
  ExecuteStructuredConfigGenerationUseCase,
  parseStructuredConfig,
  StructuredConfigShapeError,
} from "../../../src/application/use-cases/staged-generation/execute-structured-config-generation.use-case";

/**
 * Entries the pipeline reads are checked when the config is parsed. A shape a
 * later stage cannot work with is refused with the path of the entry; every
 * form the stages tolerate still imports.
 */

type Json = Record<string, unknown>;

/** A config that fills every checked field, as fresh objects on each call. */
function fullConfig(): Json {
  return {
    project: "shop",
    apps: [{ name: "web", deployment: "vercel", responsibilities: ["UI"] }],
    bounded_contexts: [
      {
        name: "Orders",
        app: "web",
        responsibility: "Takes orders",
        aggregates: [{ name: "Order", fields: [{ name: "id", key: true }] }],
        value_objects: [
          {
            name: "Channel",
            underlying: "enum",
            values: ["email"],
            rules: ["known"],
          },
        ],
        events_published: ["OrderPlaced"],
      },
      {
        name: "Billing",
        layers: {
          application: {
            ports: { in: ["PayPort"], out: ["InvoiceRepositoryPort"] },
            port_descriptions: { PayPort: "Takes a payment" },
          },
          infrastructure: { adapters: ["PayControllerAdapter"] },
        },
      },
    ],
    use_cases: { Orders: [{ name: "PlaceOrder", command: "PlaceOrder" }] },
    context_mappings: [
      {
        upstream: "Orders",
        downstream: "Billing",
        pattern: "ACL",
        mechanism: "events",
        events: ["OrderPlaced"],
      },
    ],
  };
}

function withValue(path: string, value: unknown): Json {
  const config = fullConfig();
  const keys = path.split(".");
  let target = config as Record<string, unknown>;
  for (const key of keys.slice(0, -1)) target = target[key] as Json;
  target[keys.at(-1)!] = value;
  return config;
}

async function generate(config: Json) {
  const llm = {
    sendRequest: async () => ({ success: true, value: { content: "" } }),
    streamStructuredRequest: async function* () {
      yield { success: true, value: '{"type":"result","passed":true}\n' };
    },
  } as unknown as SendStructuredRequestPort;
  const transactions = {
    begin: async () => ({ id: "txn" }),
    transition: async () => ({}),
    rollback: async () => ({}),
  } as unknown as TransactionManagerPort;
  return new ExecuteStructuredConfigGenerationUseCase(
    llm,
    transactions,
  ).execute(JSON.stringify(config));
}

const NOT_LISTS = [7, true, "text", { name: "x" }];
const NOT_TEXT = [7, true, ["x"], { name: "x" }];

const REFUSED: Array<[at: string, values: unknown[]]> = [
  ["apps", NOT_LISTS],
  ["apps.0.deployment", NOT_TEXT],
  ["apps.0.responsibilities", NOT_LISTS],
  ["apps.0.responsibilities.0", NOT_TEXT],
  ["bounded_contexts.0.responsibility", NOT_TEXT],
  ["bounded_contexts.0.aggregates", NOT_LISTS],
  ["bounded_contexts.0.aggregates.0.fields", NOT_LISTS],
  ["bounded_contexts.0.aggregates.0.fields.0", [null]],
  ["bounded_contexts.0.aggregates.0.fields.0.name", [undefined, null, 7, {}]],
  ["bounded_contexts.0.value_objects", NOT_LISTS],
  ["bounded_contexts.0.value_objects.0.values", NOT_LISTS],
  ["bounded_contexts.0.value_objects.0.rules", [7, true, { name: "x" }]],
  ["bounded_contexts.0.events_published", NOT_LISTS],
  ["bounded_contexts.1.layers.application.port_descriptions.PayPort", NOT_TEXT],
  ["use_cases", [7, true, "text"]],
  ["use_cases.Orders", [7, true, "text"]],
  ["use_cases.Orders.0", [null, 7, true, "text", ["x"]]],
  ["use_cases.Orders.0.name", [undefined, null, 7, ["x"], { name: "x" }]],
  ["use_cases.Orders.0.command", NOT_TEXT],
  ["context_mappings", NOT_LISTS],
  ["context_mappings.0.pattern", NOT_TEXT],
  ["context_mappings.0.mechanism", NOT_TEXT],
  ["context_mappings.0.events", NOT_LISTS],
];

function shownPath(at: string): string {
  return at
    .replace("apps.0", "apps.web")
    .replace("bounded_contexts.0", "bounded_contexts.Orders")
    .replace("bounded_contexts.1", "bounded_contexts.Billing")
    .replace("aggregates.0", "aggregates.Order")
    .replace("value_objects.0", "value_objects.Channel")
    .replace("context_mappings.0", "context_mappings.Orders → Billing")
    .replace(/\.(\d)/g, "[$1]");
}

describe("parseStructuredConfig — entry checks", () => {
  it("accepts the config the cases below change one field of", async () => {
    const result = await generate(fullConfig());
    assert.equal(result.success, true);
  });

  for (const [at, values] of REFUSED) {
    const shown = shownPath(at);
    for (const value of values) {
      it(`refuses ${JSON.stringify(value)} at ${at} and names the path`, () => {
        assert.throws(
          () => parseStructuredConfig(JSON.stringify(withValue(at, value))),
          (error: unknown) => {
            assert.ok(error instanceof StructuredConfigShapeError);
            assert.ok(
              error.message.startsWith(`Config field "${shown}" must be `),
              error.message,
            );
            return true;
          },
        );
      });
    }
  }

  it("refuses the relationship and via aliases by the name the author used", () => {
    for (const alias of ["relationship", "via"]) {
      const config = fullConfig();
      config.context_mappings = [
        { upstream: "Orders", downstream: "Billing", [alias]: 7 },
      ];
      assert.throws(
        () => parseStructuredConfig(JSON.stringify(config)),
        new RegExp(`Orders → Billing\\.${alias}" must be text`),
      );
    }
  });

  it("names the path when a YAML entry is a map with a key toString", () => {
    assert.throws(
      () =>
        parseStructuredConfig(
          "bounded_contexts:\n  - { name: A, responsibility: { toString: x } }\n",
        ),
      /^StructuredConfigShapeError: .*"bounded_contexts\.A\.responsibility"/,
    );
  });

  it("shortens a long value in the message", () => {
    assert.throws(
      () =>
        parseStructuredConfig(
          JSON.stringify({ bounded_contexts: "x".repeat(50_000) }),
        ),
      (error: unknown) =>
        error instanceof StructuredConfigShapeError &&
        error.message.length < 400,
    );
  });
});

describe("parseStructuredConfig — accepted forms run to a manifest", () => {
  const ACCEPTED: Array<[title: string, at: string, value: unknown]> = [
    ["an empty value for a list field", "apps", null],
    ["an empty use-case entry", "use_cases.Orders", null],
    ["an explicit empty use-case list", "use_cases.Orders", []],
    ["a single use-case object", "use_cases.Orders", { name: "PlaceOrder" }],
    ["an empty use-case object", "use_cases.Orders", {}],
    [
      "enum values that are not text",
      "bounded_contexts.0.value_objects.0.values",
      [1, true, null, { name: "email" }],
    ],
    [
      "a single rule as text",
      "bounded_contexts.0.value_objects.0.rules",
      "known",
    ],
    [
      "field names instead of field objects",
      "bounded_contexts.0.aggregates.0.fields",
      ["id"],
    ],
    ["a field without a name", "bounded_contexts.0.aggregates.0.fields", [{}]],
    ["a number as app version", "apps.0.version", 14],
    ["an unknown extra key", "bounded_contexts.0.team", { lead: ["x", null] }],
    [
      "one port name instead of a list",
      "bounded_contexts.1.layers.application.ports.in",
      "PayPort",
    ],
  ];
  for (const [title, at, value] of ACCEPTED) {
    it(title, async () => {
      const result = await generate(withValue(at, value));
      assert.equal(
        result.success,
        true,
        result.success ? "" : String(result.error),
      );
    });
  }

  it("a map with a key toString, also where it is printed", async () => {
    const map = { toString: "x" };
    const config = fullConfig();
    config.use_cases = { toString: [{ name: "Run", actor: [map] }] };
    config.bounded_contexts = [
      {
        name: "toString",
        type: map,
        description: map,
        value_objects: [{ name: "Channel", underlying: "enum", values: [map] }],
        events_published: [map],
        domain_models: {
          entities: [{ name: "Order", attributes: { a: map } }],
        },
      },
    ];
    const result = await generate(config);
    assert.ok(result.success, result.success ? "" : String(result.error));
  });

  it("uses a single use-case object when the model names no port", async () => {
    const result = await generate(
      withValue("use_cases.Orders", { name: "PlaceOrder" }),
    );
    assert.ok(result.success);
    assert.match(result.value.yaml, /PlaceOrderPort/);
  });

  it("names a notifier port for each plain enum value of a channel", async () => {
    const result = await generate(
      withValue("bounded_contexts.0.value_objects.0.values", [
        "email",
        7,
        null,
      ]),
    );
    assert.ok(result.success);
    assert.match(result.value.yaml, /EmailNotifierPort/);
    assert.match(result.value.yaml, /7NotifierPort/);
    assert.doesNotMatch(result.value.yaml, /NullNotifierPort/i);
  });
});

describe("names that every object already has as a member", () => {
  for (const name of ["constructor", "hasOwnProperty", "__proto__"]) {
    it(`a context named ${name} finds only its own use cases`, async () => {
      const config = fullConfig();
      config.bounded_contexts = [{ name }];
      const result = await generate(config);
      assert.equal(result.success, true);
    });

    it(`primary_use_cases of a context named ${name} are kept`, () => {
      const config = parseStructuredConfig(
        JSON.stringify({
          bounded_contexts: [{ name, primary_use_cases: [{ name: "Run" }] }],
        }),
      );
      assert.deepEqual(Object.entries(config.use_cases ?? {}), [
        [name, [{ name: "Run" }]],
      ]);
    });

    it(`a port and an adapter named ${name} get no foreign description or binding`, () => {
      const config = parseStructuredConfig(
        JSON.stringify({
          bounded_contexts: [
            {
              name: "Orders",
              layers: {
                application: { ports: { in: [name] }, port_descriptions: {} },
                infrastructure: { adapters: [name], adapter_implements: {} },
              },
            },
          ],
        }),
      );
      const portMap = buildPreDefinedPortMap(config);
      assert.equal(portMap.contexts[0].in[0].description, name);
      const bindings = buildPreDefinedAdapterBindings(config, portMap);
      assert.equal(
        typeof bindings.contexts[0].adapters[0].implements,
        "string",
      );
    });
  }
});

describe("manifest dialect — a context's own port and adapter slots", () => {
  const dialect = (slot: unknown) =>
    JSON.stringify({
      contexts: [
        {
          name: "Orders",
          path: "packages/orders",
          layers: {
            application: { ports: { in: slot, out: slot } },
            infrastructure: { adapters: slot },
          },
        },
      ],
      ports: [
        { name: "GetOrderPort", path: "packages/orders/in" },
        { name: "OrderRepositoryPort", path: "packages/orders/out" },
      ],
      adapters: [
        {
          name: "OrderRepositoryAdapter",
          context: "Orders",
          implements: "OrderRepositoryPort",
        },
      ],
    });
  const slots = (slot: unknown) => {
    const layers = parseStructuredConfig(dialect(slot)).bounded_contexts[0]
      .layers;
    return {
      in: layers?.application?.ports?.in,
      out: layers?.application?.ports?.out,
      adapters: layers?.infrastructure?.adapters,
    };
  };

  it("reads a single name as a list of one", () => {
    assert.deepEqual(slots("Own"), {
      in: ["Own", "GetOrderPort"],
      out: ["Own", "OrderRepositoryPort"],
      adapters: ["Own", "OrderRepositoryAdapter"],
    });
  });

  for (const slot of [null, 7, true, { name: "x" }, []]) {
    it(`reads ${JSON.stringify(slot)} as an empty list`, () => {
      assert.deepEqual(slots(slot), {
        in: ["GetOrderPort"],
        out: ["OrderRepositoryPort"],
        adapters: ["OrderRepositoryAdapter"],
      });
    });
  }
});
