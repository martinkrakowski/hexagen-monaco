// packages/ontology/__tests__/browser-preview.test.ts
//
// Named tests for UNIT HXO3 (Browser Preview Adapter). Each test must fail
// when its change is reverted.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  MAX_ONTOLOGY_SOURCE_BYTES,
  normalizeOntologyAst,
  serializeOntologyAst,
} from "../src/core/OntologyCodec.js";
import { OntologyCodecError } from "../src/core/OntologyAst.js";
import {
  createPostgresTargetEmitter,
  decodeOntologySource,
} from "../src/index.js";
import type { TargetEmitterPort } from "../src/core/TargetEmitterPort.js";
import {
  CANONICAL_PREVIEW_PATH,
  buildOntologyPreview,
} from "../src/core/OntologyPreview.js";
import {
  previewOntologySource,
  toEditorPreviewFiles,
} from "../src/adapters/browser/index.js";
import type { BrowserOntologyPreviewOptions } from "../src/adapters/browser/index.js";
import type { Result } from "../src/core/OntologyAst.js";

const VALID_SOURCE = JSON.stringify({
  schema_version: "1.0",
  access: { roles: { admin: ["public"] } },
  entities: [
    {
      name: "Widget",
      sensitivity_group: "public",
      identity_keys: ["id"],
      properties: {
        id: { type: "uuid" },
        title: { type: "string" },
      },
      bounded_context: "widgets",
    },
    {
      name: "Part",
      sensitivity_group: "public",
      identity_keys: ["id"],
      properties: { id: { type: "uuid" } },
    },
  ],
  links: [
    {
      name: "widget_parts",
      from: "Widget",
      to: "Part",
      cardinality: "one_to_many",
      join: { from_field: "id", to_field: "id" },
    },
  ],
  kinetic_actions: [
    {
      name: "rename_widget",
      bounded_context: "widgets",
      target: "Widget",
      allowed_roles: ["admin"],
      payload: { title: { type: "string" } },
      invariants: [],
    },
  ],
});

function options(
  overrides: Partial<BrowserOntologyPreviewOptions> = {},
): BrowserOntologyPreviewOptions {
  return {
    parse: JSON.parse,
    knownBoundedContexts: new Set(["widgets"]),
    ...overrides,
  };
}

describe("previewOntologySource", () => {
  it("previewOntologySource_decodes_via_decodeOntologySource_and_emits_canonical_file", () => {
    const result = previewOntologySource(VALID_SOURCE, options());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const preview = result.value;

    // canonicalJson matches normalize + serialize of the decoded document.
    expect(preview.canonicalJson).toBe(
      serializeOntologyAst(normalizeOntologyAst(preview.document)),
    );

    // The deterministic canonical file is always present.
    const canonical = preview.files.find(
      (file) => file.path === CANONICAL_PREVIEW_PATH,
    );
    expect(canonical).toBeDefined();
    expect(canonical?.content).toBe(preview.canonicalJson);

    // Summary counts / names for entities, links, actions, roles.
    expect(preview.summary.entityCount).toBe(2);
    expect(preview.summary.linkCount).toBe(1);
    expect(preview.summary.kineticActionCount).toBe(1);
    expect(preview.summary.roleCount).toBe(1);
    expect(preview.summary.entityNames).toEqual(["Part", "Widget"]);
    expect(preview.summary.linkNames).toEqual(["widget_parts"]);
    expect(preview.summary.kineticActionNames).toEqual(["rename_widget"]);
    expect(preview.summary.roleNames).toEqual(["admin"]);

    // Editor descriptors are read-only and mirror the emitted files.
    const editorFiles = toEditorPreviewFiles(preview);
    expect(editorFiles).toHaveLength(preview.files.length);
    for (const file of editorFiles) {
      expect(file.readOnly).toBe(true);
      expect(
        preview.files.some(
          (emitted) =>
            emitted.path === file.path && emitted.content === file.content,
        ),
      ).toBe(true);
    }
  });

  it("previewOntologySource_refuses_oversized_source_before_parse", () => {
    let parseCalls = 0;
    const parse = (text: string): unknown => {
      parseCalls += 1;
      return JSON.parse(text);
    };
    // The oversized source must be refused with BOUNDS_EXCEEDED BEFORE the
    // injected parser is ever invoked.
    const result = previewOntologySource(
      " ".repeat(MAX_ONTOLOGY_SOURCE_BYTES + 1),
      options({ parse }),
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBeInstanceOf(OntologyCodecError);
    expect((result.error as OntologyCodecError).code).toBe("BOUNDS_EXCEEDED");
    expect(parseCalls).toBe(0);
  });

  it("previewOntologySource_refuses_hostile_and_invalid_ontology_without_throwing", () => {
    // Prototype-polluting key → PROTOTYPE_POLLUTION. (A raw literal string:
    // a JS object literal `{ __proto__: ... }` would set the prototype, not
    // an own key — the codec refuses the own key JSON.parse materialises.)
    const polluting = previewOntologySource(
      '{"__proto__":{"polluted":true},"schema_version":"1.0","access":{"roles":{"admin":["public"]}},"entities":[],"links":[],"kinetic_actions":[]}',
      options(),
    );
    expect(polluting.success).toBe(false);
    if (!polluting.success) {
      expect(polluting.error).toBeInstanceOf(OntologyCodecError);
      expect((polluting.error as OntologyCodecError).code).toBe(
        "PROTOTYPE_POLLUTION",
      );
    }

    // Unknown bounded_context → UNKNOWN_BOUNDED_CONTEXT.
    const unknownContextSource = JSON.stringify({
      schema_version: "1.0",
      access: { roles: { admin: ["public"] } },
      entities: [
        {
          name: "Widget",
          sensitivity_group: "public",
          identity_keys: ["id"],
          properties: { id: { type: "uuid" } },
          bounded_context: "not_a_declared_context",
        },
      ],
      links: [],
      kinetic_actions: [],
    });
    const unknownContext = previewOntologySource(
      unknownContextSource,
      options(),
    );
    expect(unknownContext.success).toBe(false);
    if (!unknownContext.success) {
      expect(unknownContext.error).toBeInstanceOf(OntologyCodecError);
      expect((unknownContext.error as OntologyCodecError).code).toBe(
        "UNKNOWN_BOUNDED_CONTEXT",
      );
    }

    // Malformed JSON → MALFORMED_ONTOLOGY.
    const malformed = previewOntologySource("{not json", options());
    expect(malformed.success).toBe(false);
    if (!malformed.success) {
      expect(malformed.error).toBeInstanceOf(OntologyCodecError);
      expect((malformed.error as OntologyCodecError).code).toBe(
        "MALFORMED_ONTOLOGY",
      );
    }

    // Malformed YAML via a throwing injected parser → MALFORMED_ONTOLOGY.
    const malformedYaml = previewOntologySource(
      "entities: [unclosed",
      options({
        parse: () => {
          throw new SyntaxError("yaml parse failed");
        },
      }),
    );
    expect(malformedYaml.success).toBe(false);
    if (!malformedYaml.success) {
      expect(malformedYaml.error).toBeInstanceOf(OntologyCodecError);
      expect((malformedYaml.error as OntologyCodecError).code).toBe(
        "MALFORMED_ONTOLOGY",
      );
    }
  });
});

describe("buildOntologyPreview", () => {
  it("buildOntologyPreview_sorts_emitted_files_deterministically_and_propagates_emitter_error", () => {
    const decoded = previewOntologySource(VALID_SOURCE, options());
    expect(decoded.success).toBe(true);
    if (!decoded.success) return;

    const fileOf = (path: string): TargetEmitterPort => ({
      targetId: path,
      emit: () => ({
        success: true,
        value: [
          {
            path,
            content: `// ${path}`,
          },
        ],
      }),
    });
    const zz = fileOf("zz/types.ts");
    const aa = fileOf("aa/queries.sql");
    const bb = fileOf("bb/notes.md");

    // Two custom emitters supplied in REVERSE order: the files list must
    // still come out sorted by path (compareCodePoint), with the canonical
    // file always present.
    const result = buildOntologyPreview(decoded.value.document, [zz, aa, bb]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const paths = result.value.files.map((file) => file.path);
    const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    expect(paths).toEqual(sorted);
    expect(paths).toEqual([
      "aa/queries.sql",
      "bb/notes.md",
      CANONICAL_PREVIEW_PATH,
      "zz/types.ts",
    ]);

    // A failing emitter's err(...) is propagated WITHOUT throwing.
    const failure: Result<readonly []> = {
      success: false,
      error: new OntologyCodecError(
        "UNSUPPORTED_TYPE",
        "test-emitter",
        "emitter boom",
      ),
    };
    const failing: TargetEmitterPort = {
      targetId: "failing",
      emit: () => failure,
    };
    const failed = buildOntologyPreview(decoded.value.document, [failing]);
    expect(failed.success).toBe(false);
    if (failed.success) return;
    expect(failed.error).toBeInstanceOf(OntologyCodecError);
    expect((failed.error as OntologyCodecError).code).toBe("UNSUPPORTED_TYPE");
  });

  it("buildOntologyPreview_never_throws_when_an_emitter_throws", () => {
    const decoded = previewOntologySource(VALID_SOURCE, options());
    expect(decoded.success).toBe(true);
    if (!decoded.success) return;

    // A defective emitter that throws instead of returning err(...): the
    // pipeline must still honour its "never throws" contract and return a
    // typed refusal.
    const throwing: TargetEmitterPort = {
      targetId: "throwing-emitter",
      emit: () => {
        throw new Error("emitter exploded");
      },
    };
    let result: ReturnType<typeof buildOntologyPreview>;
    expect(() => {
      result = buildOntologyPreview(decoded.value.document, [throwing]);
    }).not.toThrow();
    expect(result!.success).toBe(false);
    if (result!.success) return;
    expect(result!.error).toBeInstanceOf(OntologyCodecError);
    expect((result!.error as OntologyCodecError).code).toBe("UNSUPPORTED_TYPE");
    expect((result!.error as OntologyCodecError).path).toBe("throwing-emitter");
    expect((result!.error as OntologyCodecError).message).toContain(
      "emitter exploded",
    );
  });

  it("buildOntologyPreview_survives_a_cause_whose_toPrimitive_throws", () => {
    const decoded = previewOntologySource(VALID_SOURCE, options());
    expect(decoded.success).toBe(true);
    if (!decoded.success) return;

    // A thrown cause that makes String(cause) itself throw: Stringification
    // must not raise, so the pipeline still returns a typed refusal whose
    // message contains a SAFE description of the hostile cause.
    const hostile = Object.create(null) as {
      [Symbol.toPrimitive]: () => never;
    };
    Object.defineProperty(hostile, Symbol.toPrimitive, {
      get() {
        throw new TypeError("toPrimitive exploded");
      },
    });
    const throwing: TargetEmitterPort = {
      targetId: "hostile-emitter",
      emit: () => {
        throw hostile;
      },
    };
    let result: ReturnType<typeof buildOntologyPreview>;
    expect(() => {
      result = buildOntologyPreview(decoded.value.document, [throwing]);
    }).not.toThrow();
    expect(result!.success).toBe(false);
    if (result!.success) return;
    expect((result!.error as OntologyCodecError).code).toBe("UNSUPPORTED_TYPE");
    expect((result!.error as OntologyCodecError).message).toContain(
      "hostile-emitter",
    );
  });

  it("buildOntologyPreview_is_byte_stable_when_emitters_return_duplicate_paths", () => {
    const decoded = previewOntologySource(VALID_SOURCE, options());
    expect(decoded.success).toBe(true);
    if (!decoded.success) return;

    // Two emitters emitting the SAME path with different content: sorting by
    // path alone is not a total order, so emitter order could leak into the
    // output. The content tie-breaker must make the result byte-stable
    // regardless of the order the emitters are supplied in.
    const emitterOf = (
      id: string,
      path: string,
      content: string,
    ): TargetEmitterPort => ({
      targetId: id,
      emit: () => ({
        success: true,
        value: [{ path, content }],
      }),
    });
    const first = emitterOf("first", "dup/out.txt", "// first");
    const second = emitterOf("second", "dup/out.txt", "// second");

    const forward = buildOntologyPreview(decoded.value.document, [
      first,
      second,
    ]);
    const reverse = buildOntologyPreview(decoded.value.document, [
      second,
      first,
    ]);
    expect(forward.success).toBe(true);
    expect(reverse.success).toBe(true);
    if (!forward.success || !reverse.success) return;
    expect(reverse.value.files).toEqual(forward.value.files);
    // Duplicates are preserved but in a deterministic, emitter-order-free order.
    expect(
      forward.value.files
        .filter((file) => file.path === "dup/out.txt")
        .map((file) => file.content),
    ).toEqual(["// first", "// second"]);
  });
});

describe("buildOntologyPreview with PostgresTargetEmitter", () => {
  it("buildOntologyPreview_previews_postgres_emitter_on_fixture", () => {
    const fixture = readFileSync(
      new URL("./fixtures/customer-project.ontology.json", import.meta.url),
      "utf8",
    );
    const decoded = decodeOntologySource(fixture, {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: new Set(["intake", "projects", "billing"]),
    });
    expect(decoded.success).toBe(true);
    if (!decoded.success) return;

    const emitter = createPostgresTargetEmitter({ isProxy: types.isProxy });
    const result = buildOntologyPreview(decoded.value, [emitter]);
    expect(result.success).toBe(true);
    if (!result.success) return;
    const preview = result.value;

    // The canonical file is always present, byte-stable against the codec.
    const canonical = preview.files.find(
      (file) => file.path === CANONICAL_PREVIEW_PATH,
    );
    expect(canonical).toBeDefined();
    expect(canonical?.content).toBe(preview.canonicalJson);
    expect(preview.canonicalJson).toBe(
      serializeOntologyAst(normalizeOntologyAst(preview.document)),
    );

    // The PostgreSQL emitter contributed ALL generated files, sorted by path.
    const paths = preview.files.map((file) => file.path);
    expect(paths).toEqual([
      "contracts.ts",
      "ontology.canonical.json",
      "rls.sql",
      "schema.ts",
      "verify.ts",
    ]);
    const schema = preview.files.find((file) => file.path === "schema.ts");
    const contracts = preview.files.find(
      (file) => file.path === "contracts.ts",
    );
    expect(schema?.content).toContain("pgTable(");
    expect(contracts?.content).toContain("CustomerSchema");

    // The emitter's targetId flows into a failing-emitter refusal path too.
    expect(emitter.targetId).toBe("postgres");
  });
});

describe("browser_entrypoint_and_core_contain_no_node_imports", () => {
  const read = (relative: string): string =>
    readFileSync(new URL(relative, import.meta.url), "utf8");

  it("has zero node:/fs/path/adapters-node imports in core and browser entries", () => {
    // Strip line comments: prose like "ZERO node:* imports" is not an import.
    const code = (source: string): string =>
      source.replace(/^\s*\/\/.*$/gm, "");
    const sources: Array<[string, string]> = [
      ["core preview", code(read("../src/core/OntologyPreview.ts"))],
      ["core barrel", code(read("../src/core/index.ts"))],
      ["browser adapter", code(read("../src/adapters/browser/index.ts"))],
    ];
    for (const [label, source] of sources) {
      expect(source, label).not.toMatch(/node:/);
      // Static imports, single OR double quoted, of bare Node built-ins.
      expect(source, label).not.toMatch(
        /from\s+["'](fs|path|util|net|http)["']/,
      );
      // Dynamic import / require of bare Node built-ins (any quote style).
      expect(source, label).not.toMatch(
        /(?:import|require)\(\s*["'](fs|path|util|net|http)["']\s*\)/,
      );
      expect(source, label).not.toMatch(/adapters\/node/);
    }
  });

  it("package.json subpath exports point at emitted dist files", () => {
    const pkg = JSON.parse(read("../package.json")) as {
      exports: Record<string, Record<string, string>>;
    };
    expect(pkg.exports["./browser"]).toEqual({
      types: "./dist/adapters/browser/index.d.ts",
      default: "./dist/adapters/browser/index.js",
    });
    expect(pkg.exports["./core"]).toEqual({
      types: "./dist/core/index.d.ts",
      default: "./dist/core/index.js",
    });
    for (const target of [
      pkg.exports["./browser"].types,
      pkg.exports["./browser"].default,
      pkg.exports["./core"].types,
      pkg.exports["./core"].default,
    ]) {
      expect(target.startsWith("./dist/")).toBe(true);
      expect(target.endsWith(".d.ts") || target.endsWith(".js")).toBe(true);
    }
  });
});
