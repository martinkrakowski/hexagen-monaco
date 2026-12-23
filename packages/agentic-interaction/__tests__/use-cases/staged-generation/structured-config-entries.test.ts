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

/** What a later stage cannot read is refused; every other form still imports. */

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
        aggregates: [
          { name: "Order", fields: [{ name: "id", key: true }] },
          { name: "OrderLine", root: false, fields: [{ name: "sku" }] },
        ],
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
  ["bounded_contexts.0.responsibility", [{ name: "x" }, ["x", { a: 1 }]]],
  ["bounded_contexts.0.aggregates", NOT_LISTS],
  ["bounded_contexts.0.aggregates.0.fields", NOT_LISTS],
  ["bounded_contexts.0.aggregates.0.fields.0", [null]],
  ["bounded_contexts.0.value_objects", [7, true, { name: "x" }]],
  ["bounded_contexts.0.value_objects.0.values", NOT_LISTS],
  ["bounded_contexts.0.value_objects.0.rules", [7, true, { name: "x" }]],
  ["bounded_contexts.0.events_published", [7, true, { name: "x" }]],
  ["use_cases.Orders", ["text"]],
  ["use_cases.Orders.0", [null, 7, true, "text", ["x"]]],
  ["use_cases.Orders.0.name", [undefined, null, 7, ["x"], { name: "x" }]],
  ["context_mappings", NOT_LISTS],
  ["context_mappings.0.pattern", NOT_TEXT],
  ["context_mappings.0.mechanism", NOT_TEXT],
];

function shownPath(at: string): string {
  return at
    .replace("apps.0", "apps.web")
    .replace("bounded_contexts.0", "bounded_contexts.Orders")
    .replace("aggregates.0", "aggregates.Order")
    .replace("value_objects.0", "value_objects.Channel")
    .replace("context_mappings.0", "context_mappings.Orders → Billing")
    .replace(/\.(\d)/g, "[$1]");
}

describe("parseStructuredConfig — entry checks", () => {
  for (const [at, values] of REFUSED) {
    for (const value of values) {
      it(`refuses ${JSON.stringify(value)} at ${at} and names the path`, () => {
        assert.throws(
          () => parseStructuredConfig(JSON.stringify(withValue(at, value))),
          (error: unknown) =>
            error instanceof StructuredConfigShapeError &&
            error.message.startsWith(
              `Config field "${shownPath(at)}" must be `,
            ),
        );
      });
    }
  }

  it.each([
    [
      "the alias relationship",
      "context_mappings: [{ upstream: A, downstream: A, relationship: 7 }]",
      /"context_mappings\.A → A\.relationship" must be text/,
    ],
    [
      "the alias via",
      "context_mappings: [{ upstream: A, downstream: A, via: 7 }]",
      /"context_mappings\.A → A\.via" must be text/,
    ],
    [
      "an entry that is a map with a key toString",
      "apps: [{ name: web, deployment: { toString: x } }]",
      /"apps\.web\.deployment" must be text/,
    ],
    [
      "an entry of a config that only the recovery pass can read",
      "use_cases: { A: [null] }\nmethods:\n  run: (id: string) => Order",
      /"use_cases\.A\[0\]" must be a use case/,
    ],
  ])("names the path of %s", (_title, yamlText, message) => {
    assert.throws(
      () =>
        parseStructuredConfig(`bounded_contexts: [{ name: A }]\n${yamlText}`),
      (error: unknown) =>
        error instanceof StructuredConfigShapeError &&
        message.test(error.message),
    );
  });

  it("shortens a long value in the message", () => {
    const config = { bounded_contexts: "x".repeat(50_000) };
    assert.throws(
      () => parseStructuredConfig(JSON.stringify(config)),
      /^StructuredConfigShapeError: .{100,400}$/,
    );
  });
});

describe("parseStructuredConfig — accepted forms run to a manifest", () => {
  const ORDERS = "bounded_contexts.0";
  const PORTS = "bounded_contexts.1.layers.application";
  const VALUES = `${ORDERS}.value_objects.0.values`;
  // `shows` is a part of the manifest that depends on the value.
  const ACCEPTED: Array<[at: string, values: unknown[], shows?: RegExp]> = [
    ["project", ["shop"]], // the config the other cases change one field of
    ["apps", [null]],
    ["apps.0.version", [14]],
    [`${ORDERS}.team`, [{ lead: ["x", null] }]],
    [`${ORDERS}.responsibility`, [["Takes", "orders"]], /Takes; orders/],
    [`${ORDERS}.responsibility`, [7, true, [], [null]]],
    [`${ORDERS}.aggregates`, ["", null, []]],
    [`${ORDERS}.aggregates.0.fields`, [["id"], [{}], [{ key: true }]]],
    [`${ORDERS}.aggregates.0.fields.0.name`, [7, { toString: "x" }]],
    [`${ORDERS}.aggregates.1.fields`, [{ sku: "string" }, 7, [null]], /Line/],
    [`${ORDERS}.value_objects`, ["", "text"]],
    [VALUES, [false, 0, ""]],
    [VALUES, [["email", 7, null, { a: 1 }]], /EmailNotifierPort[^]*7Notifier/],
    [`${ORDERS}.value_objects.0.rules`, [false, 0, "", "known"]],
    [`${ORDERS}.events_published`, ["", "OrderPlaced"]],
    [`${PORTS}.ports.in`, ["PayPort"], /- PayPort/],
    [`${PORTS}.port_descriptions.PayPort`, [7, ["x"], { a: 1 }], /- PayPort/],
    ["use_cases", [7, false, "text", ["x"], [null]]],
    ["use_cases.Orders", [null, 7, false, "", [], {}]],
    ["use_cases.Orders", [{ name: "PlaceOrder" }], /- PlaceOrderPort/],
    ["use_cases.Orders.0.command", [7, ["x"], { a: 1 }], /- PlaceOrderPort/],
    // Not read: Billing has its ports, Other is no context, Stripe is external.
    ["use_cases.Billing", ["Pay", ["Pay", null, 7, {}]], /- PayPort/],
    ["use_cases.Other", ["Pay", ["Pay", null, 7, {}]]],
    [
      "context_mappings.0",
      [{ upstream: "Stripe", downstream: "Billing", pattern: 7 }],
    ],
    ["context_mappings.0.events", [7, "OrderPlaced", { a: 1 }]],
  ];
  for (const form of ["bounded_contexts", "contexts"]) {
    for (const [at, values, shows] of ACCEPTED) {
      for (const value of values) {
        it(`${JSON.stringify(value)} at ${at} (${form})`, async () => {
          const { bounded_contexts, ...rest } = withValue(at, value);
          const result = await generate({ ...rest, [form]: bounded_contexts });
          assert.ok(result.success, result.success ? "" : String(result.error));
          assert.match(result.value.yaml, shows ?? /InvoiceRepositoryPort/);
          assert.doesNotMatch(
            result.value.yaml,
            /undefined|null|object Object/i,
          );
        });
      }
    }
  }

  it("names of built-in members as keys, also where the map is printed", async () => {
    const map = { constructor: "x", prototype: "y", toString: "z" };
    const config = fullConfig();
    config.use_cases = { ...map, toString: [{ name: "Run", actor: [map] }] };
    config.bounded_contexts = [
      {
        name: "toString",
        type: map,
        description: map,
        value_objects: [{ name: "Channel", underlying: "enum", values: [map] }],
        events_published: [map],
        domain_models: { entities: [{ name: "Order", attributes: map }] },
      },
    ];
    const result = await generate(config);
    assert.ok(result.success, result.success ? "" : String(result.error));
    assert.match(result.value.yaml, /RunPort/);
  });

  it("a constructor signature among the methods, as text", () => {
    const config = parseStructuredConfig(
      "bounded_contexts:\n  - name: A\n    methods:\n      constructor: (id: string) => Order\n",
    );
    assert.deepEqual(config.bounded_contexts, [
      { name: "A", methods: { constructor: "(id: string) => Order" } },
    ]);
  });
});

describe("names that every object already has as a member", () => {
  for (const name of ["constructor", "hasOwnProperty", "__proto__"]) {
    it(`a context named ${name} finds only its own use cases`, async () => {
      const config = { ...fullConfig(), bounded_contexts: [{ name }] };
      assert.equal((await generate(config)).success, true);
    });

    it(`${name} names a context with use cases, a port and an adapter`, () => {
      const layers = {
        application: { ports: { in: [name] }, port_descriptions: {} },
        infrastructure: { adapters: [name], adapter_implements: {} },
      };
      const primary_use_cases = [{ name: "Run" }];
      const config = parseStructuredConfig(
        JSON.stringify({
          bounded_contexts: [{ name, primary_use_cases, layers }],
        }),
      );
      assert.deepEqual(Object.entries(config.use_cases ?? {}), [
        [name, primary_use_cases],
      ]);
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
