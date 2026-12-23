import { normalizeContextName } from "../../../../domain/index";
import type {
  StructuredConfigField,
  StructuredConfigAggregate,
  StructuredConfigUseCase,
  StructuredConfigApp,
  StructuredConfig,
} from "./types";
import { StructuredConfigShapeError } from "./shape";

/** A non-empty array. An explicit `[]` counts as "absent" so a canonical empty
 * placeholder doesn't block dialect mapping (#256 review). */
function hasItems(v: unknown): v is unknown[] {
  return Array.isArray(v) && v.length > 0;
}

/**
 * Whether a canonical `use_cases` map entry carries real content. Mirrors what
 * `buildDomainAnalysisFromConfig` accepts (`Array.isArray(ucs) ? ucs : [ucs]`):
 * a non-empty array OR a single use-case object. An explicit `[]` (or a
 * null/primitive) is treated as "absent" so it neither blocks nor overwrites
 * dialect-derived use cases — but an object-form entry like
 * `use_cases: { Orders: { name: "Charge" } }` still wins, as it did before the
 * empty-array fix (#256 review).
 */
function hasUseCaseContent(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return typeof v === "object" && v !== null;
}

/**
 * Keep only dialect entries that are objects with a non-empty string `name`.
 * Drops primitives / nameless objects so normalization never yields
 * `name: undefined` — which would derive broken downstream names like
 * `undefinedRepositoryPort` (#256 review).
 */
function withName<T>(arr: T[] | undefined): Array<T & { name: string }> {
  if (!Array.isArray(arr)) return [];
  return arr.filter((x): x is T & { name: string } => {
    if (typeof x !== "object" || x === null) return false;
    const name = (x as { name?: unknown }).name;
    return typeof name === "string" && name.trim().length > 0;
  });
}

/**
 * Map a dialect domain object's `attributes` to canonical fields. Accepts both
 * authoring shapes: a `{ name: type }` map and a list of `{ name, type }` objects.
 * The `id` attribute is flagged as the identity key.
 */
function dialectAttributesToFields(
  attrs: unknown,
): StructuredConfigField[] | undefined {
  let fields: StructuredConfigField[] = [];
  if (Array.isArray(attrs)) {
    fields = attrs
      .filter(
        (a): a is { name: string; type?: unknown } =>
          typeof a === "object" &&
          a !== null &&
          typeof (a as { name?: unknown }).name === "string",
      )
      .map((a) => ({
        name: a.name,
        type: a.type != null ? String(a.type) : "unknown",
        key: a.name === "id",
      }));
  } else if (attrs && typeof attrs === "object") {
    fields = Object.entries(attrs as Record<string, unknown>).map(
      ([name, type]) => ({ name, type: String(type), key: name === "id" }),
    );
  }
  return fields.length > 0 ? fields : undefined;
}

function dialectToAggregate(
  obj: { name: string; attributes?: unknown },
  root: boolean,
): StructuredConfigAggregate {
  return {
    name: obj.name,
    root,
    fields: dialectAttributesToFields(obj.attributes),
  };
}

/**
 * Fields authored in another form than the canonical one, where the meaning is
 * plain: a list or a number as `responsibility` is written out, one event name
 * is a list of one, and empty text in place of a list means "not given". Text
 * in place of `value_objects` names no value object.
 */
function normalizeTextFields(ctx: Record<string, unknown>): void {
  const { responsibility, aggregates, value_objects, events_published } = ctx;
  const items: unknown[] = [responsibility].flat();
  if (
    (responsibility ?? null) !== null &&
    items.every((item) => item === null || typeof item !== "object")
  ) {
    ctx.responsibility = items.join("; ");
  }
  if (aggregates === "") delete ctx.aggregates;
  if (typeof value_objects === "string") delete ctx.value_objects;
  if (typeof events_published === "string") {
    ctx.events_published = [events_published];
  }
}

/**
 * Map the rich "hexagonal" import dialect onto the canonical StructuredConfig
 * fields the pipeline actually reads — `aggregates`, `value_objects`,
 * `events_published`, `layers.application.ports`, and the top-level `use_cases`
 * map. Only fills a canonical field when it is empty/absent, so a spec already in
 * canonical form is untouched. Without this, a spec authored with `domain_models`
 * / `primary_use_cases` / `domain_events` / `ports.{primary,driven}` silently
 * loses all of its domain content (buildDomainAnalysisFromConfig reads none of
 * those keys), which surfaced as "0 use cases" in the import review.
 */
export function normalizeDialect(config: StructuredConfig): StructuredConfig {
  if (!Array.isArray(config.bounded_contexts)) return config;

  // Crash-proofing (import-hardening G4): a context entry without a usable
  // string `name` used to crash the pipeline MID-RUN — a 500 after minutes of
  // LLM work (`inferContextTypeWithConfidence` calls `ctx.name.toLowerCase()`,
  // classification keys on the name). Drop such entries at ingestion, before
  // the SPEC_REVIEW screen, so the user reviews exactly what will import; if
  // nothing survives, fail fast with the same shape error a missing
  // `bounded_contexts` produces.
  const namedContexts = config.bounded_contexts.filter(
    (ctx) =>
      ctx !== null &&
      typeof ctx === "object" &&
      typeof (ctx as { name?: unknown }).name === "string" &&
      (ctx as { name: string }).name.trim().length > 0,
  );
  if (namedContexts.length === 0) {
    throw new StructuredConfigShapeError(
      "Config must have at least one bounded context with a string 'name'.",
    );
  }
  config.bounded_contexts = namedContexts;

  // Dialect: `project` may be an object ({ name, description, version, ... }), but
  // the pipeline expects the project NAME as a string. Coerce to `.name` so a
  // downstream `${config.project}` / projectName never becomes "[object Object]"
  // — which otherwise kebab-cases into a garbage `system`/`scope` in the manifest.
  const projectValue: unknown = config.project;
  if (projectValue && typeof projectValue === "object") {
    const name = (projectValue as { name?: unknown }).name;
    config.project =
      typeof name === "string" && name.trim().length > 0 ? name : undefined;
  }

  // LLM-emitted configs (loose-spec conversion, Stage-7 repairs) are only
  // shape-checked, and `apps`/`context_mappings` flow VERBATIM into the
  // assembled manifest — where the accept screen's strict ManifestSchema
  // requires app objects with a string `name` and mappings with both
  // endpoints. Filter/coerce at the source so the reviewed spec is already
  // clean and pipeline internals (e.g. `normalizeContextName(m.upstream)`,
  // `apps.find(a => a.name === …)`) can't hit undefined. This runs BEFORE the
  // SPEC_REVIEW screen, so nothing is silently changed after user approval;
  // the Stage-5 schema gate remains the reporting backstop.
  if (Array.isArray(config.apps)) {
    config.apps = (config.apps as unknown[]).flatMap((app) => {
      if (typeof app === "string" && app.trim().length > 0) {
        return [{ name: app.trim() } as StructuredConfigApp];
      }
      if (
        app !== null &&
        typeof app === "object" &&
        typeof (app as { name?: unknown }).name === "string" &&
        (app as { name: string }).name.trim().length > 0
      ) {
        return [app as StructuredConfigApp];
      }
      return [];
    });
  }
  if (Array.isArray(config.context_mappings)) {
    config.context_mappings = config.context_mappings.filter(
      (m) =>
        m !== null &&
        typeof m === "object" &&
        typeof m.upstream === "string" &&
        m.upstream.trim().length > 0 &&
        typeof m.downstream === "string" &&
        m.downstream.trim().length > 0,
    );
  }

  // Keyed by context name, which may be any string: a Map, not an object.
  const useCasesFromDialect = new Map<string, StructuredConfigUseCase[]>();
  // Canonical top-level `use_cases` win over the dialect even when keyed by a
  // context alias (`name` vs `short`) — `lookupUseCases` resolves both — so compare
  // on the normalized form, not exact keys, before taking dialect use cases. Only
  // an entry with real content counts (`hasUseCaseContent`: non-empty array or a
  // single object): an empty `use_cases: { Orders: [] }` placeholder must neither
  // block (here) nor — at merge time — clobber the dialect's primary_use_cases,
  // while an object-form `{ Orders: { name: "Charge" } }` still wins (#256 review).
  const canonicalUseCases = Object.fromEntries(
    Object.entries(config.use_cases ?? {}).filter(([, ucs]) =>
      hasUseCaseContent(ucs),
    ),
  );
  const canonicalUseCaseKeys = new Set(
    Object.keys(canonicalUseCases).map((k) => normalizeContextName(k)),
  );

  // Architectural-plane → canonical type. The shared-kernel zone is the one
  // "plane" with a canonical context-TYPE equivalent — and it's the field the
  // R02/R03/R09 (and R17) exemptions read. Authors express it as a per-context
  // `plane: shared-kernel` and/or a top-level `planes: { shared-kernel: [...] }`
  // block; neither is canonical, so both are read defensively. Mis-typing a
  // shared kernel as a regular context floods the review with R02/R17 (a
  // port-mapped type-only context) instead of the single R09 the author wants.
  const sharedKernelNames = new Set<string>();
  const planesBlock = (config as { planes?: Record<string, unknown> }).planes;
  if (planesBlock && typeof planesBlock === "object") {
    for (const key of ["shared-kernel", "shared_kernel"]) {
      const members = (planesBlock as Record<string, unknown>)[key];
      if (Array.isArray(members)) {
        for (const m of members) {
          if (typeof m === "string" && m.trim().length > 0) {
            sharedKernelNames.add(normalizeContextName(m));
          }
        }
      }
    }
  }

  for (const ctx of config.bounded_contexts) {
    const dm = ctx.domain_models;
    normalizeTextFields(ctx as unknown as Record<string, unknown>);

    // Canonical lists can be LLM-emitted too: a nameless aggregate flows into
    // the domain analysis as an `undefined` name and ends as `- null` in the
    // manifest's `entities` list, which the accept-screen schema rejects.
    // Filter BEFORE the dialect mapping below so an all-nameless canonical
    // list correctly falls back to `domain_models`.
    if (hasItems(ctx.aggregates)) ctx.aggregates = withName(ctx.aggregates);
    if (hasItems(ctx.value_objects)) {
      ctx.value_objects = withName(ctx.value_objects);
    }
    if (Array.isArray(ctx.events_published)) {
      ctx.events_published = ctx.events_published.filter(
        (e): e is string => typeof e === "string" && e.trim().length > 0,
      );
    }

    // Map a shared-kernel plane onto the canonical `type` (see note above). An
    // explicit `type: shared-kernel` already works; a shared-kernel plane wins
    // over a non-shared-kernel `type` (generic/core/supporting), since the plane
    // is the explicit structural designation.
    // Compare separator-stripped so every authoring casing maps — the manifest
    // dialect writes `plane: SharedKernel` (lowercases to "sharedkernel",
    // which the previous hyphen/underscore-only comparison missed).
    const planeStr =
      typeof ctx.plane === "string"
        ? ctx.plane
            .toLowerCase()
            .trim()
            .replace(/[-_\s]/g, "")
        : "";
    const ctxNameNorm =
      typeof ctx.name === "string" ? normalizeContextName(ctx.name) : "";
    if (
      (planeStr === "sharedkernel" ||
        (ctxNameNorm !== "" && sharedKernelNames.has(ctxNameNorm))) &&
      String(ctx.type ?? "").toLowerCase() !== "shared-kernel" &&
      String(ctx.type ?? "").toLowerCase() !== "shared_kernel"
    ) {
      ctx.type = "shared-kernel";
    }

    // domain_models.{aggregates,entities} → ctx.aggregates. Declared `aggregates`
    // are roots; `entities` are child entities (root:false) when an explicit
    // `aggregates` list is present, otherwise the legacy entities-only shape
    // treats each entity as a root. An explicit empty `aggregates: []` is treated
    // as absent; nameless entries are dropped.
    if (!hasItems(ctx.aggregates)) {
      const dialectAggregates = withName(dm?.aggregates);
      const dialectEntities = withName(dm?.entities);
      const entitiesAreRoots = dialectAggregates.length === 0;
      const mapped: StructuredConfigAggregate[] = [
        ...dialectAggregates.map((a) => dialectToAggregate(a, true)),
        ...dialectEntities.map((e) => dialectToAggregate(e, entitiesAreRoots)),
      ];
      if (mapped.length > 0) {
        ctx.aggregates = mapped;
      }
    }

    // domain_models.value_objects → value_objects (dialect uses `type` for the
    // underlying kind, e.g. `type: enum`).
    if (!hasItems(ctx.value_objects)) {
      const vos = withName(dm?.value_objects);
      if (vos.length > 0) {
        ctx.value_objects = vos.map((vo) => ({
          name: vo.name,
          underlying: vo.type,
          values: vo.values,
        }));
      }
    }

    // domain_events (objects) → events_published (names).
    if (!hasItems(ctx.events_published) && Array.isArray(ctx.domain_events)) {
      const names = ctx.domain_events
        .map((e) => (e as { name?: unknown })?.name)
        .filter(
          (n): n is string => typeof n === "string" && n.trim().length > 0,
        );
      if (names.length > 0) ctx.events_published = names;
    }

    // ports.{primary → in; driven + secondary_references → out} →
    // layers.application.ports, so the pre-defined-port path honours the contracts
    // the author declared. Empty declared ports count as absent.
    const declaredPorts = ctx.layers?.application?.ports;
    const declaredPortCount =
      (declaredPorts?.in?.length ?? 0) + (declaredPorts?.out?.length ?? 0);
    if (ctx.ports && declaredPortCount === 0) {
      // Dedupe: a name can appear in both `driven` and `secondary_references`.
      const inPorts = [
        ...new Set(withName(ctx.ports.primary).map((p) => p.name)),
      ];
      const outPorts = [
        ...new Set([
          ...withName(ctx.ports.driven).map((p) => p.name),
          ...(Array.isArray(ctx.ports.secondary_references)
            ? ctx.ports.secondary_references
            : []
          ).filter(
            (n): n is string => typeof n === "string" && n.trim().length > 0,
          ),
        ]),
      ];
      if (inPorts.length > 0 || outPorts.length > 0) {
        ctx.layers = {
          ...ctx.layers,
          application: {
            ...ctx.layers?.application,
            ports: { in: inPorts, out: outPorts },
          },
        };
      }
    }

    // primary_use_cases → top-level use_cases map (per-context `use_cases` is
    // forbidden in the canonical shape — `use_cases?: never`). Nameless use cases
    // are dropped; skip when the context name itself isn't usable as a key.
    const ucs = withName(ctx.primary_use_cases);
    if (ucs.length > 0 && ctx.name) {
      // Skip when canonical use_cases already cover this context under any of its
      // aliases — canonical wins, and we must not leave a duplicate dialect entry
      // keyed by a different alias that downstream analysis would also pick up.
      const coveredByCanonical = [ctx.name, ctx.short]
        .filter((v): v is string => typeof v === "string" && v.length > 0)
        .some((v) => canonicalUseCaseKeys.has(normalizeContextName(v)));
      if (!coveredByCanonical) {
        useCasesFromDialect.set(
          ctx.name,
          ucs.map((uc) => ({ name: uc.name })),
        );
      }
    }
  }

  if (useCasesFromDialect.size > 0) {
    // A non-empty canonical `use_cases` entry wins over the dialect; empty
    // placeholders were dropped above, so they neither block nor overwrite it.
    config.use_cases = {
      ...Object.fromEntries(useCasesFromDialect),
      ...canonicalUseCases,
    };
  }

  return config;
}
