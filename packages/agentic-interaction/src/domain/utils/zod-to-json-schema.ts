import type { ZodTypeAny } from "zod";

/**
 * JSON Schema of a zod schema, for showing a model the shape its answer must
 * have. It knows only the kinds the architecture commands use and throws on any
 * other, so that nothing is described more loosely than it is checked.
 */
export type JsonSchema = Record<string, unknown>;

/** The parts of a zod definition read here. */
interface Definition {
  typeName: string;
  shape: () => Record<string, ZodTypeAny>;
  unknownKeys: "strict" | "strip" | "passthrough";
  catchall: ZodTypeAny;
  innerType: ZodTypeAny;
  checks: { kind: string; value: number }[];
  value: unknown;
  values: string[];
  type: ZodTypeAny;
  minLength: { value: number } | null;
  maxLength: { value: number } | null;
  exactLength: { value: number } | null;
  options: ZodTypeAny[];
}

const definitionOf = (schema: ZodTypeAny) => schema._def as Definition;

function unsupported(what: string): never {
  throw new Error(`zodToJsonSchema: ${what} is not supported`);
}

function objectSchema(def: Definition): JsonSchema {
  if (def.unknownKeys === "passthrough") unsupported("an open object");
  if (definitionOf(def.catchall).typeName !== "ZodNever") {
    unsupported("a catch-all");
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(def.shape())) {
    const fieldDef = definitionOf(field);
    const optional = fieldDef.typeName === "ZodOptional";
    properties[key] = zodToJsonSchema(optional ? fieldDef.innerType : field);
    if (!optional) required.push(key);
  }
  return {
    type: "object",
    properties,
    required,
    ...(def.unknownKeys === "strict" ? { additionalProperties: false } : {}),
  };
}

function stringSchema(def: Definition): JsonSchema {
  const result: JsonSchema = { type: "string" };
  for (const check of def.checks) {
    if (check.kind === "min") result.minLength = check.value;
    else if (check.kind === "max") result.maxLength = check.value;
    else unsupported(`the string check "${check.kind}"`);
  }
  return result;
}

export function zodToJsonSchema(schema: ZodTypeAny): JsonSchema {
  const def = definitionOf(schema);
  switch (def.typeName) {
    case "ZodObject":
      return objectSchema(def);
    case "ZodString":
      return stringSchema(def);
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodLiteral":
      if (typeof def.value !== "string") unsupported("a non-string literal");
      return { const: def.value };
    case "ZodEnum":
      return { type: "string", enum: [...def.values] };
    case "ZodArray":
      if (def.exactLength) unsupported("an exact array length");
      return {
        type: "array",
        items: zodToJsonSchema(def.type),
        ...(def.minLength ? { minItems: def.minLength.value } : {}),
        ...(def.maxLength ? { maxItems: def.maxLength.value } : {}),
      };
    case "ZodUnion":
    case "ZodDiscriminatedUnion":
      return { anyOf: def.options.map(zodToJsonSchema) };
    default:
      return unsupported(def.typeName);
  }
}
