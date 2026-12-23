import { normalizeContextName } from "../../../../domain/index";
import { ctxHasPreDefinedPorts } from "./context-predicates";
import type {
  StructuredConfig,
  StructuredConfigContext,
  StructuredConfigUseCase,
} from "./types";

export class StructuredConfigShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuredConfigShapeError";
  }
}

/** Its own class, so a caller can refuse this case before it starts a run. */
export class StructuredConfigContextLimitError extends StructuredConfigShapeError {}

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
function listAt(path: Path, value: unknown): Array<Record<string, unknown>> {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : refuse(path, "a list", value);
}

function assertText(path: Path, value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== "string") {
    refuse(path, "text", value);
  }
}

/** The names and short names of contexts, in the form lookups compare. */
function normalizedNames(contexts: StructuredConfigContext[]): Set<string> {
  return new Set(
    contexts.flatMap(({ name, short }) =>
      [name, short || name].map(normalizeContextName),
    ),
  );
}

/**
 * Check the entries the pipeline reads AFTER `normalizeDialect`, i.e. on the
 * canonical fields and without the nameless entries it drops. A shape is
 * refused, with the path of the entry, only when a later stage fails on it or
 * would write it into the manifest as something else than text; everything the
 * stages tolerate or do not read passes untouched.
 *
 * Contexts, apps and mappings appear in a path by name, not by position: the
 * normalizer may have dropped entries, so a position would point elsewhere in
 * the author's file.
 */
export function validateStructuredConfigEntries(
  config: StructuredConfig,
): void {
  for (const app of listAt(["apps"], config.apps)) {
    const at: Path = ["apps", String(app.name)];
    assertText([...at, "deployment"], app.deployment);
    const items = [...at, "responsibilities"];
    listAt(items, app.responsibilities).forEach((item, i) =>
      assertText([...items, i], item),
    );
  }

  for (const ctx of config.bounded_contexts) {
    const at: Path = ["bounded_contexts", ctx.name];
    assertText([...at, "responsibility"], ctx.responsibility);
    for (const aggregate of listAt([...at, "aggregates"], ctx.aggregates)) {
      // Fields are read for the identity of an aggregate root only.
      if (aggregate.root === false) continue;
      const fields = [...at, "aggregates", String(aggregate.name), "fields"];
      listAt(fields, aggregate.fields).forEach((field, i) => {
        if (field === null) refuse([...fields, i], "a field", field);
      });
    }
    for (const vo of listAt([...at, "value_objects"], ctx.value_objects)) {
      const voAt = [...at, "value_objects", String(vo.name)];
      // `values` is read for enums only; `values: false` means none.
      if (vo.underlying === "enum" && vo.values) {
        listAt([...voAt, "values"], vo.values);
      }
      if (vo.rules && typeof vo.rules !== "string") {
        listAt([...voAt, "rules"], vo.rules);
      }
    }
    listAt([...at, "events_published"], ctx.events_published);
  }

  const known = normalizedNames(config.bounded_contexts);
  for (const mapping of listAt(["context_mappings"], config.context_mappings)) {
    // A mapping with an external system is not read.
    const ends = [mapping.upstream, mapping.downstream] as string[];
    if (!ends.every((end) => known.has(normalizeContextName(end)))) continue;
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
  }
}

/**
 * The `use_cases` map as the later stages read it: lists of named use cases,
 * with a `command` only where it is text. A single use case is a list of one;
 * an empty value or a number holds none.
 *
 * Ports are derived from the use cases of a context that declares no ports, so
 * there an entry without a name is refused. Under any other key such an entry
 * is never used, and is left out.
 */
export function readUseCases(
  config: StructuredConfig,
): Record<string, StructuredConfigUseCase[]> {
  const derivesPorts = normalizedNames(
    config.bounded_contexts.filter((ctx) => !ctxHasPreDefinedPorts(ctx)),
  );
  const read = (context: string, value: unknown): StructuredConfigUseCase[] => {
    const isList = Array.isArray(value);
    if (!isList && (!value || !/^(object|string)$/.test(typeof value))) {
      return [];
    }
    return (isList ? value : [value]).flatMap((entry: unknown, i: number) => {
      const isMap =
        typeof entry === "object" && entry !== null && !Array.isArray(entry);
      const useCase = { ...(isMap ? entry : {}) } as StructuredConfigUseCase;
      const { name, command } = useCase as Partial<StructuredConfigUseCase>;
      if (typeof command !== "string") delete useCase.command;
      // `Orders: {}` is the author's placeholder: it stays and is counted, and
      // `lookupUseCases` derives no port from it.
      const isPlaceholder = !isList && isMap && name === undefined;
      if (typeof name === "string" || isPlaceholder) return [useCase];
      if (derivesPorts.has(normalizeContextName(context))) {
        const at: Path = ["use_cases", context, ...(isList ? [i] : [])];
        if (isMap) refuse([...at, "name"], "text", name);
        refuse(at, 'a use case with a "name"', entry);
      }
      return [];
    });
  };
  return Object.fromEntries(
    Object.entries(config.use_cases ?? {}).map(([context, value]) => [
      context,
      read(context, value),
    ]),
  );
}
