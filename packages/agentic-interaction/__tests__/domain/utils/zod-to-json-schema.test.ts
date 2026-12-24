import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  ArchitectureCommandSchema,
  ArchitectureProposalSchema,
  MAX_COMMANDS,
  MAX_DESCRIPTION_LENGTH,
  MAX_NAME_LENGTH,
  type ArchitectureCommandType,
} from "@hexagen/project-configuration";
import {
  zodToJsonSchema,
  type JsonSchema,
} from "../../../src/domain/utils/zod-to-json-schema";

interface ObjectSchema {
  type: "object";
  properties: Record<string, JsonSchema>;
  required: string[];
  additionalProperties?: boolean;
}

const proposal = zodToJsonSchema(ArchitectureProposalSchema);
const commands = (proposal.items as { anyOf: ObjectSchema[] }).anyOf;
const kinds = ArchitectureCommandSchema.options.map(
  (option) => option.shape.type.value,
);
const commandFor = (kind: string) => {
  const found = commands.find(
    (command) => (command.properties.type as { const: string }).const === kind,
  );
  assert.ok(found, kind);
  return found;
};

const KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "minLength",
  "maxLength",
  "const",
  "enum",
  "items",
  "minItems",
  "maxItems",
  "anyOf",
]);

/**
 * Whether `value` satisfies `schema`, for the keywords the converter writes.
 * It throws on any other keyword or type, so none is passed over.
 */
function satisfies(schema: JsonSchema, value: unknown): boolean {
  for (const keyword of Object.keys(schema)) {
    assert.ok(KEYWORDS.has(keyword), keyword);
  }
  const s = schema as {
    type?: string;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    additionalProperties?: false;
    minLength?: number;
    maxLength?: number;
    const?: unknown;
    enum?: unknown[];
    items?: JsonSchema;
    minItems?: number;
    maxItems?: number;
    anyOf?: JsonSchema[];
  };
  if (s.anyOf) return s.anyOf.some((option) => satisfies(option, value));
  if ("const" in s) return value === s.const;
  if (s.enum && !s.enum.includes(value)) return false;
  switch (s.type) {
    case "string": {
      if (typeof value !== "string") return false;
      const length = Array.from(value).length;
      return (
        length >= (s.minLength ?? 0) && length <= (s.maxLength ?? Infinity)
      );
    }
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return (
        Array.isArray(value) &&
        value.length >= (s.minItems ?? 0) &&
        value.length <= (s.maxItems ?? Infinity) &&
        value.every((item) => satisfies(s.items as JsonSchema, item))
      );
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return false;
      }
      const properties = s.properties ?? {};
      return (
        (s.required ?? []).every((key) => key in value) &&
        Object.entries(value).every(([key, field]) =>
          key in properties
            ? satisfies(properties[key], field)
            : s.additionalProperties !== false,
        )
      );
    }
    default:
      return assert.fail(`type ${s.type}`);
  }
}

/** One valid command of each kind, and one the schema must refuse. */
const examples: Record<ArchitectureCommandType, [object, object]> = {
  add_context: [
    { type: "add_context", name: "billing" },
    { type: "add_context", name: "a".repeat(MAX_NAME_LENGTH + 1) },
  ],
  rename_context: [
    { type: "rename_context", context: "orders", to: "sales" },
    { type: "rename_context", context: "orders", to: "" },
  ],
  describe_context: [
    { type: "describe_context", context: "orders", description: "" },
    {
      type: "describe_context",
      context: "orders",
      description: "a".repeat(MAX_DESCRIPTION_LENGTH + 1),
    },
  ],
  remove_context: [
    { type: "remove_context", context: "orders" },
    { type: "remove_context", context: "orders", cascade: true },
  ],
  add_item: [
    { type: "add_item", context: "orders", kind: "entity", name: "Order" },
    { type: "add_item", context: "orders", kind: "service", name: "Order" },
  ],
  remove_item: [
    { type: "remove_item", context: "orders", kind: "entity", name: "Order" },
    { type: "remove_item", context: "orders", kind: "entity" },
  ],
  add_port: [
    { type: "add_port", context: "orders", port: "rest-controller" },
    { type: "add_port", context: "orders", port: "smoke-signal" },
  ],
  remove_port: [
    { type: "remove_port", context: "orders", port: "relational-db" },
    { type: "remove_port", context: "", port: "relational-db" },
  ],
  add_relation: [
    {
      type: "add_relation",
      consumer: "orders",
      provider: "billing",
      integrationPattern: "acl",
      communicationBoundary: "networked",
    },
    {
      type: "add_relation",
      consumer: "orders",
      provider: "billing",
      integrationPattern: "shared",
      communicationBoundary: "networked",
    },
  ],
  remove_relation: [
    { type: "remove_relation", consumer: "orders", provider: "billing" },
    { type: "remove_relation", consumer: "orders" },
  ],
  add_external_context: [
    {
      type: "add_external_context",
      name: "Stripe",
      relationshipType: "ACL",
      isEventDriven: true,
    },
    {
      type: "add_external_context",
      name: "Stripe",
      relationshipType: "ACL",
      isEventDriven: "yes",
    },
  ],
  remove_external_context: [
    { type: "remove_external_context", name: "Stripe" },
    { type: "remove_external_contexts", name: "Stripe" },
  ],
};

describe("zodToJsonSchema", () => {
  it("holds every command kind of the union", () => {
    assert.deepEqual(
      commands.map(
        (command) => (command.properties.type as { const: string }).const,
      ),
      kinds,
    );
    assert.deepEqual(Object.keys(examples).sort(), [...kinds].sort());
  });

  it("matches required and optional fields, limits and literals", () => {
    assert.equal(proposal.type, "array");
    assert.equal(proposal.minItems, 1);
    assert.equal(proposal.maxItems, MAX_COMMANDS);
    for (const command of commands) {
      assert.equal(command.additionalProperties, false);
    }
    assert.deepEqual(commandFor("add_context"), {
      type: "object",
      properties: {
        type: { const: "add_context" },
        name: { type: "string", minLength: 1, maxLength: MAX_NAME_LENGTH },
        description: { type: "string", maxLength: MAX_DESCRIPTION_LENGTH },
      },
      required: ["type", "name"],
      additionalProperties: false,
    });
    assert.deepEqual(commandFor("add_external_context").required, [
      "type",
      "name",
      "relationshipType",
    ]);
    assert.deepEqual(commandFor("add_item").properties.kind, {
      type: "string",
      enum: ["entity", "value_object", "domain_event"],
    });
    assert.equal(
      (commandFor("add_port").properties.port.anyOf as unknown[]).length,
      2,
    );
  });

  it("agrees with the zod schema on a valid and an invalid command of each kind", () => {
    const schema = zodToJsonSchema(ArchitectureCommandSchema);
    for (const [kind, [valid, invalid]] of Object.entries(examples)) {
      assert.equal(
        ArchitectureCommandSchema.safeParse(valid).success,
        true,
        kind,
      );
      assert.equal(satisfies(schema, valid), true, kind);
      assert.equal(
        ArchitectureCommandSchema.safeParse(invalid).success,
        false,
        kind,
      );
      assert.equal(satisfies(schema, invalid), false, kind);
    }
  });

  it("agrees with the zod schema on the number of commands", () => {
    const command = { type: "add_context", name: "billing" };
    for (const length of [0, 1, MAX_COMMANDS, MAX_COMMANDS + 1]) {
      const list = Array.from({ length }, () => command);
      assert.equal(
        satisfies(proposal, list),
        ArchitectureProposalSchema.safeParse(list).success,
        String(length),
      );
    }
  });

  it("leaves a non-strict object open", () => {
    assert.equal(
      "additionalProperties" in zodToJsonSchema(z.object({ a: z.string() })),
      false,
    );
  });

  it.each([
    ["a number", z.number()],
    ["a nullable field", z.object({ a: z.string().nullable() })],
    ["a refinement", z.string().refine(Boolean)],
    ["another string check", z.string().email()],
    ["a catch-all", z.object({}).catchall(z.string())],
    ["open keys", z.object({}).passthrough()],
    ["an optional value outside an object", z.array(z.string().optional())],
    ["a literal that is not JSON", z.literal(undefined)],
    ["an exact array length", z.array(z.string()).length(2)],
  ])("throws on %s", (_name, schema) => {
    assert.throws(() => zodToJsonSchema(schema), /zodToJsonSchema/);
  });
});
