import type { StructuredConfig } from "./types";

export class StructuredConfigShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuredConfigShapeError";
  }
}

const MAX_SHOWN_CHARS = 200;

function clip(text: string, max = MAX_SHOWN_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** `["use_cases", "Orders", 0]` → `use_cases.Orders[0]`, for error messages. */
export function formatConfigPath(path: ReadonlyArray<string | number>): string {
  const text = path
    .map((part) => (typeof part === "number" ? `[${part}]` : `.${part}`))
    .join("");
  return clip(text.replace(/^\./, "")) || "(root)";
}

export function validateStructuredConfigShape(
  parsed: unknown,
): asserts parsed is StructuredConfig {
  if (!parsed || typeof parsed !== "object") {
    throw new StructuredConfigShapeError(
      "Config must be an object at the root level.",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    !Array.isArray(obj.bounded_contexts) ||
    (obj.bounded_contexts as unknown[]).length === 0
  ) {
    throw new StructuredConfigShapeError(
      `Config must have a non-empty "bounded_contexts" array. ` +
        `Found: ${clip(JSON.stringify(obj.bounded_contexts ?? "missing"))}`,
    );
  }
}

type Path = ReadonlyArray<string | number>;

function describe(value: unknown): string {
  if (value === null) return "an empty value";
  if (value === undefined) return "nothing";
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a map";
  return `${typeof value} ${clip(JSON.stringify(value), 40)}`;
}

function refuse(path: Path, expected: string, found: unknown): never {
  throw new StructuredConfigShapeError(
    `Config field "${formatConfigPath(path)}" must be ${expected}. Found: ${describe(found)}.`,
  );
}

/** Absent and empty (`key:` with nothing after it) both count as "not given". */
function listAt(path: Path, value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : refuse(path, "a list", value);
}

function assertText(path: Path, value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== "string") {
    refuse(path, "text", value);
  }
}

/**
 * Check the entries the pipeline reads AFTER `normalizeDialect`, i.e. on the
 * canonical fields and without the nameless entries it drops. Only shapes the
 * later stages cannot work with are refused, each with the path of the entry;
 * everything they tolerate (extra keys, a single use case instead of a list, an
 * empty list, a number as a version) passes untouched.
 *
 * Contexts, apps and mappings appear in a path by name, not by position: the
 * normalizer may have dropped entries, so a position would point elsewhere in
 * the author's file.
 */
export function validateStructuredConfigEntries(
  config: StructuredConfig,
): void {
  for (const app of listAt(["apps"], config.apps) as Array<
    Record<string, unknown>
  >) {
    const at: Path = ["apps", String(app.name)];
    assertText([...at, "deployment"], app.deployment);
    const items = [...at, "responsibilities"];
    listAt(items, app.responsibilities).forEach((item, i) =>
      assertText([...items, i], item),
    );
  }

  for (const ctx of config.bounded_contexts) {
    validateContextEntries(ctx as unknown as Record<string, unknown>, [
      "bounded_contexts",
      ctx.name,
    ]);
  }

  validateUseCaseEntries(config.use_cases);

  for (const mapping of listAt(
    ["context_mappings"],
    config.context_mappings,
  ) as Array<Record<string, unknown>>) {
    const at: Path = [
      "context_mappings",
      `${String(mapping.upstream)} → ${String(mapping.downstream)}`,
    ];
    // Same precedence as buildContextMappingsFromConfig: an alias counts only
    // when the canonical field is not given.
    for (const [field, alias] of [
      ["pattern", "relationship"],
      ["mechanism", "via"],
    ] as const) {
      const used = (mapping[field] ?? null) === null ? alias : field;
      assertText([...at, used], mapping[used]);
    }
    listAt([...at, "events"], mapping.events);
  }
}

function validateContextEntries(ctx: Record<string, unknown>, at: Path): void {
  assertText([...at, "responsibility"], ctx.responsibility);

  for (const aggregate of listAt(
    [...at, "aggregates"],
    ctx.aggregates,
  ) as Array<Record<string, unknown>>) {
    const fields = [...at, "aggregates", String(aggregate.name), "fields"];
    listAt(fields, aggregate.fields).forEach((field, i) => {
      if (field === null) refuse([...fields, i], "a field", field);
      // Only the name of an identity field is read (`identityFields`).
      const { key, name } = field as Record<string, unknown>;
      if (key === true && typeof name !== "string") {
        refuse([...fields, i, "name"], "text", name);
      }
    });
  }

  for (const vo of listAt([...at, "value_objects"], ctx.value_objects) as Array<
    Record<string, unknown>
  >) {
    const voAt = [...at, "value_objects", String(vo.name)];
    // `values` is read for enums only.
    if (vo.underlying === "enum") listAt([...voAt, "values"], vo.values);
    if (typeof vo.rules !== "string") listAt([...voAt, "rules"], vo.rules);
  }

  listAt([...at, "events_published"], ctx.events_published);

  const application = (ctx.layers as Record<string, unknown> | undefined)
    ?.application as Record<string, unknown> | undefined;
  const descriptions = application?.port_descriptions;
  // A list holds no port name, so none of its items is ever read.
  if (
    typeof descriptions === "object" &&
    descriptions !== null &&
    !Array.isArray(descriptions)
  ) {
    for (const [port, text] of Object.entries(descriptions)) {
      assertText(
        [...at, "layers", "application", "port_descriptions", port],
        text,
      );
    }
  }
}

function validateUseCaseEntries(useCases: unknown): void {
  if (useCases === undefined || useCases === null) return;
  if (typeof useCases !== "object") {
    refuse(["use_cases"], "a map of context name to use cases", useCases);
  }
  for (const [context, value] of Object.entries(useCases)) {
    const at: Path = ["use_cases", context];
    const isList = Array.isArray(value);
    (isList ? value : [value]).forEach((useCase: unknown, i: number) => {
      const entryAt: Path = isList ? [...at, i] : at;
      if (
        typeof useCase !== "object" ||
        useCase === null ||
        Array.isArray(useCase)
      ) {
        refuse(entryAt, 'a use case with a "name"', useCase);
      }
      const { name, command } = useCase as Record<string, unknown>;
      // A single object without a name is the author's empty placeholder
      // (`Orders: {}`); it imports, and lookupUseCases derives nothing from it.
      if (typeof name !== "string" && (isList || name !== undefined)) {
        refuse([...entryAt, "name"], "text", name);
      }
      assertText([...entryAt, "command"], command);
    });
  }
}
