import { z } from "zod";
import { boundedContextTypeSchema } from "@hexagen/shared";
import {
  validatePortContract,
  CodecGeneratorBlockSchema,
  safeIsArray,
} from "./port-contract-schema";

/**
 * Wraps a Zod enum so validation is case-insensitive. LLM-generated manifests
 * frequently vary the casing of enum values (e.g. `"Core"` instead of `"core"`),
 * which would otherwise fail validation at parse/approval time
 * (`parseManifestToWizardData` → `ManifestSchema.safeParse`). The input string is
 * trimmed and normalized to the enum's canonical casing before validation (the
 * generation-side `coerceContextType` trims too). Most enums are
 * lowercase; pass `"upper"` for enums whose canonical values are uppercase
 * (e.g. `RelationshipPattern`: `"ACL"`, `"OHS"`).
 */
function caseInsensitiveEnum<T extends z.ZodTypeAny>(
  schema: T,
  dir: "lower" | "upper" = "lower",
) {
  return z.preprocess(
    (value) =>
      typeof value === "string"
        ? dir === "lower"
          ? value.trim().toLowerCase()
          : value.trim().toUpperCase()
        : value,
    schema,
  );
}

// Bounded-context type is the one enum shared across packages; source the
// canonical case-insensitive schema from @hexagen/shared so neither the value
// list (notably "driver") nor its normalization can drift between packages.
// Intentionally NOT wrapped in the local caseInsensitiveEnum helper (used by the
// other enums below): normalization for this type is owned by @hexagen/shared.
export const BoundedContextTypeSchema = boundedContextTypeSchema;

/** Canonical plane-name vocabulary. The schema below derives from this single
 * literal so the name list and the validator cannot drift apart. */
export const PLANE_NAMES = [
  "projection",
  "probabilistic",
  "infrastructure",
  "shared-kernel",
  "core",
  "supporting",
] as const;

export const PlaneTypeSchema = caseInsensitiveEnum(z.enum(PLANE_NAMES));

export const StatusTypeSchema = caseInsensitiveEnum(
  z.enum(["active", "frozen", "deprecated", "experimental"]),
);

export const RelationshipPatternSchema = caseInsensitiveEnum(
  z.enum(["U/D", "ACL", "SK", "P", "OHS"]),
  "upper",
);

export const RelationshipRoleSchema = caseInsensitiveEnum(
  z.enum(["upstream", "downstream", "peer"]),
);

export const RelationshipSchema = z.object({
  context: z.string(),
  pattern: RelationshipPatternSchema,
  role: RelationshipRoleSchema.optional(),
  acl: z
    .object({
      adapter: z.string(),
      location: z.string().optional(),
      notes: z.string().optional(),
    })
    .optional(),
  notes: z.string().optional(),
});

/**
 * BLOCKER guard (H1 review round 1): a bare `z.object({ contracts: ... })`
 * makes Zod itself read `contracts` through a getter during key lookup,
 * BEFORE `.superRefine` descriptor inspection runs. The `z.preprocess` below
 * intercepts the raw input first: it reads the OWN `contracts` descriptor,
 * refuses an accessor (HOSTILE_INPUT) without ever invoking it, and hands the
 * inner object a plain-data copy built from own data descriptors only —
 * `name`/`owner` are copied the same way so no getter anywhere on the port
 * object fires. Presence semantics are preserved: a present own data
 * `contracts` key (even with value `undefined`) is copied as-is, so the
 * `superRefine` below still turns it into MALFORMED_CONTRACT, while an absent
 * key passes untouched.
 */
export const PortDefinitionSchema = z
  .preprocess(
    (raw, ctx) => {
      // `Array.isArray` can throw on a revoked proxy (round 2) — route the
      // hostility through a typed HOSTILE_INPUT issue, never a throw.
      const arrayCheck = safeIsArray(raw);
      if (arrayCheck === "hostile") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contracts"],
          message: `HOSTILE_INPUT: array inspection threw (revoked or hostile proxy)`,
        });
        return z.NEVER;
      }
      if (raw === null || typeof raw !== "object" || arrayCheck) {
        // Not a port object at all — let the inner z.object produce its own
        // typed type-error; nothing here can invoke a getter.
        return raw;
      }
      let contractsDesc: PropertyDescriptor | undefined;
      try {
        contractsDesc = Object.getOwnPropertyDescriptor(raw, "contracts");
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contracts"],
          message: `HOSTILE_INPUT: descriptor inspection on "contracts" threw`,
        });
        return z.NEVER;
      }
      if (
        contractsDesc !== undefined &&
        (contractsDesc.get !== undefined || contractsDesc.set !== undefined)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contracts"],
          message: `HOSTILE_INPUT: "contracts" is an accessor; getters are never invoked`,
        });
        return z.NEVER;
      }
      const copy: Record<string, unknown> = {};
      for (const key of ["name", "owner"] as const) {
        try {
          const desc = Object.getOwnPropertyDescriptor(raw, key);
          // Accessors and thrown traps on name/owner are ignored here: the
          // inner z.object then reports the missing/invalid `name` as a
          // typed issue — never a throw.
          if (
            desc !== undefined &&
            desc.get === undefined &&
            desc.set === undefined
          ) {
            copy[key] = desc.value;
          }
        } catch {
          // Fall through: the key is simply not copied.
        }
      }
      if (contractsDesc !== undefined) {
        // A revoked Proxy as the contracts value: Zod's own `getParsedType`
        // would run `Array.isArray` on it during the inner object parse and
        // throw. Inspect it here, inside the guarded boundary, and refuse it
        // as HOSTILE_INPUT instead of ever handing it to Zod internals.
        const contractsArrayCheck = safeIsArray(contractsDesc.value);
        if (
          contractsDesc.value !== null &&
          typeof contractsDesc.value === "object" &&
          contractsArrayCheck === "hostile"
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["contracts"],
            message: `HOSTILE_INPUT: array inspection on "contracts" threw (revoked or hostile proxy)`,
          });
          return z.NEVER;
        }
        copy.contracts = contractsDesc.value;
      }
      return copy;
    },
    z.object({
      name: z.string(),
      owner: z.string().optional(),
      // Declared as `z.unknown()` WITHOUT `.optional()` semantics relied on for
      // presence: the presence check happens in `superRefine` below via
      // `Object.getOwnPropertyDescriptor(port, "contracts")` only — never
      // `port.contracts` — so a present own `contracts` property whose value is
      // `undefined` is MALFORMED, while an absent key passes untouched. The deep
      // validation itself lives in validatePortContract (port-contract-schema.ts)
      // so Zod never parses untrusted `contracts:` data before descriptor
      // inspection runs. The preprocess above guarantees this object only ever
      // sees plain data.
      contracts: z.unknown().optional(),
    }),
  )
  .superRefine((val, ctx) => {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(val, "contracts");
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contracts"],
        message: `HOSTILE_INPUT: descriptor inspection on "contracts" threw`,
      });
      return;
    }
    if (desc === undefined) {
      // Absent own property: port without contracts — valid.
      return;
    }
    if (desc.get !== undefined || desc.set !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contracts"],
        message: `HOSTILE_INPUT: "contracts" is an accessor; getters are never invoked`,
      });
      return;
    }
    const portName = typeof val.name === "string" ? val.name : "<unnamed>";
    const result = validatePortContract(desc.value, portName);
    if (!result.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contracts"],
        message: result.error.message,
      });
    }
  });

export const LegacyOrNewPortSchema = z.union([
  z.string(),
  PortDefinitionSchema,
]);

export const LayerTypeSchema = caseInsensitiveEnum(
  z.enum(["domain", "application", "infrastructure"]),
);

/**
 * A projection-plane layer. Real context files carry it (e.g.
 * `.architecture/contexts/projection/model-settings/context.yaml`), but it went
 * undeclared for a long time — and because `layers` was a plain (stripping)
 * `z.object`, `safeParse` discarded it without a word. Declared here so the
 * shape is documented, and `.passthrough()` below so an undeclared sibling is
 * never silently discarded again.
 */
const UiLayerSchema = z
  .object({
    components: z.array(z.string()).optional(),
  })
  .passthrough();

export const BoundedContextSchema = z
  .object({
    name: z.string(),
    type: BoundedContextTypeSchema.optional(),
    plane: PlaneTypeSchema.optional(),
    status: StatusTypeSchema.optional(),
    description: z.string().optional(),
    relationships: z.array(RelationshipSchema).optional(),
    // PASSTHROUGH, not strict, at every level of this subtree — a deliberate
    // choice, see the note on the schema below. Zod's default `z.object` STRIPS
    // undeclared keys, which is how `layers.ui` disappeared between the file on
    // disk and every consumer of the merged manifest.
    layers: z
      .object({
        domain: z
          .object({
            entities: z.array(z.string()).optional(),
            value_objects: z.array(z.string()).optional(),
          })
          .passthrough()
          .optional(),
        application: z
          .object({
            use_cases: z.array(z.string()).optional(),
            ports: z
              .object({
                in: z.array(LegacyOrNewPortSchema).optional(),
                out: z.array(LegacyOrNewPortSchema).optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough()
          .optional(),
        infrastructure: z
          .object({
            adapters: z.array(z.string()).optional(),
          })
          .passthrough()
          .optional(),
        ui: UiLayerSchema.optional(),
      })
      .passthrough()
      .optional(),
    depends_on: z.array(z.string()).optional(),
    wiring: z.array(z.string()).optional(),
    generator: z.record(z.unknown()).optional(),
  })
  /**
   * Why passthrough and not `.strict()`.
   *
   * Strict would have caught `layers.ui` LOUDLY instead of dropping it, which
   * is the better failure mode in the abstract. It is the wrong one here: this
   * schema is also the parser for imported and LLM-generated manifests
   * (`parseManifestToWizardData`), where tolerating unknown fields is a stated
   * requirement — the sibling `AppSchema` documents exactly that, and the
   * root schemas' `.strict()` is guarded upstream by the raw-yaml
   * `assertSupportedSchemaVersion` gate, which a context file (that carries no
   * version stamp of its own) has no equivalent of.
   *
   * Passthrough fixes the actual defect — data loss — without turning every
   * forward-compatible manifest into a hard parse failure. The declared keys
   * above still type the fields consumers rely on.
   */
  .passthrough();

export const AppSchema = z
  .object({
    name: z.string(),
    framework: z.string().optional(),
    version: z.string().optional(),
    driver: z.string().optional(),
    description: z.string().optional(),
    role: z.string().optional(),
    router: z.string().optional(),
    deployment: z.string().optional(),
    auth: z.string().optional(),
    schedule: z.string().optional(),
    ui: z
      .object({
        library: z.string().optional(),
        styling: z.string().optional(),
      })
      .optional(),
    responsibilities: z.array(z.string()).optional(),
    depends_on: z.array(z.string()).optional(),
  })
  // Silently strip unknown properties to tolerate forward-compatible imported manifests
  // and allow graceful degradation when importing specs with extra fields
  .strip();

/**
 * A cross-context transport edge (Phase 3). The wizard's `deriveCrossContextEdges`
 * emits these into the manifest; the `generateCrossContext` emitter consumes them;
 * and the arch-linter enforces `required_communication` against them (each edge's
 * transport ports must exist). Discriminated on `transport`: event-bus carries the
 * provider's `events`, network the provider's `operations`.
 *
 * Declared on BOTH manifest forms. It used to sit only on `ManifestSchema`, so a
 * split manifest could not legally declare an edge at all (`IndexManifestSchema`
 * is `.strict()`) — which is why the linter's `required-communication` rule was
 * unreachable for every split project, this repo included.
 */
export const CrossContextEdgeSchema = z.object({
  consumer: z.string(),
  provider: z.string(),
  transport: z.enum(["event-bus", "network"]),
  events: z.array(z.string()).optional(),
  operations: z.array(z.string()).optional(),
  integrationPattern: z.enum(["open-host", "acl"]).optional(),
});

/**
 * The root `generator` block. Passthrough: only `name` is declared (the
 * identity marker, see generator-identity.ts); every other key
 * (`version`, `sync`, …) is carried through untouched, exactly as the
 * previous `z.record(z.unknown())` did.
 */
export const GeneratorBlockSchema = z
  .object({
    name: z.string().min(1).optional(),
    // Typed codec block (H1). When present without `runtimeModule`, the
    // runtime module defaults to "@fleet/shared" (CodecGeneratorBlockSchema).
    codec: CodecGeneratorBlockSchema.optional(),
  })
  .passthrough();

/**
 * Optional pointer to the domain ontology, a sibling file of the manifest. Both
 * paths are relative to the workspace root; whether they stay inside it is
 * checked where they are used (`@hexagen/sync`), because that needs the disk.
 */
export const OntologyBlockSchema = z
  .object({
    source: z.string().min(1),
    out_dir: z.string().min(1),
  })
  .strict();

export const IndexManifestSchema = z
  .object({
    // Toolchain-compatibility stamp (see manifest-schema-version.ts). Note
    // `version` below is a DIFFERENT field — its `"2.0"` string is the
    // index-form discriminator (`isIndexManifest`), not a compatibility gate.
    schemaVersion: z.number().int().positive().optional(),
    version: z.string().optional(),
    description: z.string(),
    system: z.string().optional(),
    scope: z.string().optional(),
    architecture: z.string().optional(),
    planes: z.record(z.array(z.string())).optional(),
    bounded_contexts: z
      .array(
        z.object({
          name: z.string(),
          type: BoundedContextTypeSchema.optional(),
          plane: PlaneTypeSchema.optional(),
          status: StatusTypeSchema.optional(),
          file: z.string(),
          frozen_since: z.string().optional(),
        }),
      )
      .optional(),
    apps: z
      .array(
        z.object({
          name: z.string(),
          file: z.string().optional(),
        }),
      )
      .optional(),
    invariants: z.record(z.string()).optional(),
    governance: z.record(z.string()).optional(),
    agent_instructions: z.record(z.unknown()).optional(),
    relationship_patterns: z
      .record(
        z.object({
          description: z.string(),
          acl_required: z
            .union([z.boolean(), z.literal("optional")])
            .optional(),
          linter: z.string().optional(),
        }),
      )
      .optional(),
    mvk: z.record(z.unknown()).optional(),
    cross_context: z.array(CrossContextEdgeSchema).optional(),
    ontology: OntologyBlockSchema.optional(),
    workspace_config: z.string().optional(),
    legacy_config: z.string().optional(),
  })
  .strict()
  .refine(
    (data) => {
      const contexts = data.bounded_contexts ?? [];
      return contexts.every((ctx) => {
        if (ctx.plane && ctx.file) {
          return ctx.file.startsWith(`contexts/${ctx.plane}/`);
        }
        return true;
      });
    },
    {
      message: "Context plane does not match file path subdirectory",
      path: ["bounded_contexts"],
    },
  );

export const ManifestSchema = z
  .object({
    // Toolchain-compatibility stamp (positive int; absent = legacy). NOT the
    // freeform `version` string below. Compatibility is asserted against the
    // RAW yaml BEFORE this `.strict()` parse (assertSupportedSchemaVersion in
    // manifest-schema-version.ts) — this entry only keeps strict mode from
    // rejecting stamped manifests as carrying an unknown key.
    schemaVersion: z.number().int().positive().optional(),
    version: z.string().optional(),
    description: z.string().optional(),
    system: z.string().optional(),
    scope: z.string().optional(),
    // Structured workspace metadata (the canonical `workspace:` block, also the
    // first block in the few-shot examples). `system`/`scope` above are derived
    // from `workspace.name`; `workspace.description` is the only carrier of the
    // human-readable intent. Emitted by `draftToManifest` so the generated
    // manifest survives `parseManifestToWizardData`'s strict parse on the
    // "Use this manifest" path. Optional — legacy/hand-written manifests omit it.
    workspace: z
      .object({
        name: z.string(),
        description: z.string(),
      })
      .optional(),
    architecture: z.string().optional(),
    // The wizard records the chosen workspace template (e.g. "strict-enterprise")
    // alongside `architecture`; persisted into .architecture/manifest.yaml.
    workspaceTemplate: z.string().optional(),
    planes: z.record(z.array(z.string())).optional(),
    monorepo: z.record(z.unknown()).optional(),
    generator: GeneratorBlockSchema.optional(),
    mvk: z.record(z.unknown()).optional(),
    invariants: z.record(z.string()).optional(),
    governance: z.record(z.string()).optional(),
    agent_instructions: z.record(z.unknown()).optional(),
    relationship_patterns: z
      .record(
        z.object({
          description: z.string(),
          acl_required: z
            .union([z.boolean(), z.literal("optional")])
            .optional(),
          linter: z.string().optional(),
        }),
      )
      .optional(),
    bounded_contexts: z.array(BoundedContextSchema),
    apps: z.array(AppSchema).optional(),
    cross_context: z.array(CrossContextEdgeSchema).optional(),
    context_mappings: z
      .array(
        z.object({
          upstream: z.string(),
          downstream: z.string(),
          pattern: z.string().optional(),
          mechanism: z.string().optional(),
          notes: z.string().optional(),
          events: z.array(z.string()).optional(),
        }),
      )
      .optional(),
    workspaceDefaults: z.record(z.unknown()).optional(),
    ontology: OntologyBlockSchema.optional(),
    // Both side-car pointers. `mergeSplitManifest` resolves `workspace_config`
    // into the `monorepo`/`generator` blocks above and then carries the pointer
    // through with every other index key, so the merged (flat) form has to
    // accept it — this schema is `.strict()`, and the merge output is re-parsed
    // against it (sync's `validateManifest`, `parseManifestToWizardData`).
    workspace_config: z.string().optional(),
    legacy_config: z.string().optional(),
  })
  .strict();

export type Manifest = z.infer<typeof ManifestSchema>;
export type ManifestBoundedContext = z.infer<typeof BoundedContextSchema>;
export type PortDefinition = z.infer<typeof PortDefinitionSchema>;
export type Relationship = z.infer<typeof RelationshipSchema>;
export type IndexManifest = z.infer<typeof IndexManifestSchema>;
export type PlaneType = z.infer<typeof PlaneTypeSchema>;
export type IndexBoundedContextEntry = z.infer<
  typeof IndexManifestSchema
>["bounded_contexts"] extends Array<infer T> | undefined
  ? T
  : never;

export type App = z.infer<typeof AppSchema>;
