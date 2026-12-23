import { describe, it } from "vitest";
import assert from "node:assert/strict";
import * as yaml from "js-yaml";
import {
  MAX_STRUCTURED_CONFIG_CHARS,
  parseStructuredConfig,
  StructuredConfigShapeError,
} from "../../../src/application/use-cases/staged-generation/execute-structured-config-generation.use-case";
import {
  boundedLoadOptions,
  MAX_STRUCTURED_CONFIG_CONTEXTS,
  MAX_STRUCTURED_CONFIG_DEPTH,
  MAX_STRUCTURED_CONFIG_NODES,
  MAX_STRUCTURED_CONFIG_TEXT,
} from "../../../src/application/use-cases/staged-generation/structured-config/limits";
import { MAX_LOOSE_SPEC_INPUT_CHARS } from "../../../src/application/use-cases/staged-generation/execute-loose-spec-conversion.use-case";
import { sanitizePseudoYaml } from "../../../src/domain/utils/sanitize-pseudo-yaml";

/** Every import limit, from both sides: the refusal and what still passes. */

const CONTEXTS = "bounded_contexts:\n  - name: Orders\n";

function refusal(raw: string): string {
  try {
    parseStructuredConfig(raw);
  } catch (error) {
    assert.ok(
      error instanceof StructuredConfigShapeError,
      `expected StructuredConfigShapeError, got ${String(error).slice(0, 200)}`,
    );
    return error.message;
  }
  return assert.fail("the config was accepted");
}

function names(raw: string): string[] {
  return parseStructuredConfig(raw).bounded_contexts.map((c) => c.name);
}

describe("parseStructuredConfig — length limit", () => {
  const ofLength = (chars: number) => {
    const head = `${CONTEXTS}    responsibility: `;
    return head + "x".repeat(chars - head.length);
  };

  it("accepts a config of exactly the limit and refuses one character more", () => {
    const atLimit = ofLength(MAX_STRUCTURED_CONFIG_CHARS);
    assert.equal(atLimit.length, MAX_STRUCTURED_CONFIG_CHARS);
    assert.deepEqual(names(atLimit), ["Orders"]);
    assert.match(refusal(`${atLimit}x`), /too large \(exceeds 200,000/);
  });

  it("does not count what the recovery pass adds to the author's text", () => {
    const line = "      - run(a: A): B\n";
    const head = `${CONTEXTS}    methods:\n`;
    const count = Math.floor(
      (MAX_STRUCTURED_CONFIG_CHARS - head.length) / line.length,
    );
    const raw = head + line.repeat(count);
    assert.ok(raw.length <= MAX_STRUCTURED_CONFIG_CHARS);
    assert.ok(sanitizePseudoYaml(raw).length > MAX_STRUCTURED_CONFIG_CHARS);
    assert.deepEqual(names(raw), ["Orders"]);
  });

  it("is not lower than the limit of the conversion that parses with it", () => {
    assert.ok(MAX_STRUCTURED_CONFIG_CHARS >= MAX_LOOSE_SPEC_INPUT_CHARS);
  });
});

describe("parseStructuredConfig — YAML aliases", () => {
  /** `levels` lists, each holding the previous one ten times. */
  const nested = (levels: number) => {
    let raw = "l0: &l0 [x, x, x, x, x, x, x, x, x, x]\n";
    for (let i = 1; i < levels; i++) {
      raw += `l${i}: &l${i} [${Array(10)
        .fill(`*l${i - 1}`)
        .join(", ")}]\n`;
    }
    return raw + CONTEXTS;
  };

  it("accepts ordinary reuse through an anchor and a merge key", () => {
    const config = parseStructuredConfig(
      [
        "shared: &fields",
        "  - { name: id, type: string, key: true }",
        "base: &base { type: core }",
        "bounded_contexts:",
        "  - { <<: *base, name: Orders, aggregates: [{ name: Order, fields: *fields }] }",
        "  - { <<: *base, name: Billing, aggregates: [{ name: Invoice, fields: *fields }] }",
      ].join("\n"),
    );
    assert.deepEqual(
      config.bounded_contexts.map((c) => [
        c.type,
        c.aggregates?.[0].fields?.[0].name,
      ]),
      [
        ["core", "id"],
        ["core", "id"],
      ],
    );
  });

  it("measures nested aliases written out: 11,110 values pass, 1.1 million do not", () => {
    assert.deepEqual(names(nested(4)), ["Orders"]);
    assert.match(refusal(nested(6)), /YAML aliases are written out/);
  });

  it("refuses forty levels of nested aliases without walking them out", () => {
    // 10^40 values written out: only a walk that visits each list once ends.
    assert.match(refusal(nested(40)), /YAML aliases are written out/);
  });

  it("limits repeated long text, which adds few values", () => {
    const long = "x".repeat(50_000);
    const raw = (times: number) =>
      `text: &t ${long}\nall: [${Array(times).fill("*t").join(", ")}]\n${CONTEXTS}`;
    assert.ok(20 * long.length >= MAX_STRUCTURED_CONFIG_TEXT);
    assert.deepEqual(names(raw(10)), ["Orders"]);
    assert.match(refusal(raw(20)), /YAML aliases are written out/);
  });

  it("counts an aliased list used as a map key while the document is read", () => {
    const raw = (times: number) =>
      `names: &n [${"x".repeat(50_000)}, y]\nall:\n${"  - { ? *n : 1 }\n".repeat(times)}${CONTEXTS}`;
    assert.deepEqual(names(raw(15)), ["Orders"]);
    assert.throws(
      () => yaml.load(raw(20), boundedLoadOptions()),
      /YAML aliases are written out/,
    );
  });

  it("limits repeated merge keys while the document is read", () => {
    const keys = Array.from({ length: 5_000 }, (_, i) => `k${i}: 1`).join(", ");
    const raw = (times: number) =>
      `base: &b { ${keys} }\nall:\n${"  - <<: *b\n".repeat(times)}${CONTEXTS}`;
    assert.deepEqual(names(raw(5)), ["Orders"]);
    // 9,000 copies of 5,000 keys. Measured after the load, this would first
    // build 45 million entries.
    const started = performance.now();
    assert.match(refusal(raw(9_000)), /YAML aliases are written out/);
    assert.ok(performance.now() - started < 4_000);
  });

  it("refuses a config that contains itself and names the place", () => {
    assert.match(
      refusal(`loop: &a\n  next: [*a]\n${CONTEXTS}`),
      /must not contain itself: "loop\.next\[0\]"/,
    );
  });

  it("applies the limits to every document of a multi-document config", () => {
    assert.match(
      refusal(`project: p\n---\n${nested(6)}`),
      /YAML aliases are written out/,
    );
  });

  it("never refuses a config without aliases for its number of values", () => {
    const head = `{"bounded_contexts":[{"name":"Orders"}],"extra":[0`;
    const items = (MAX_STRUCTURED_CONFIG_CHARS - head.length) / 2 - 1;
    const raw = `${head}${",0".repeat(items)}]}`;
    assert.ok(items * 2 > 0.99 * MAX_STRUCTURED_CONFIG_NODES);
    assert.deepEqual(names(raw), ["Orders"]);
  });
});

describe("parseStructuredConfig — nesting limit", () => {
  // The root map is one level, each bracket one more.
  const json = (brackets: number) =>
    `{"bounded_contexts":[{"name":"Orders"}],"extra":${"[".repeat(brackets)}1${"]".repeat(brackets)}}`;
  const yamlText = (brackets: number) =>
    `${CONTEXTS}extra: ${"[".repeat(brackets)}1${"]".repeat(brackets)}\n`;

  for (const [format, make] of [
    ["JSON", json],
    ["YAML", yamlText],
  ] as const) {
    it(`accepts ${MAX_STRUCTURED_CONFIG_DEPTH} levels of ${format} and refuses one more`, () => {
      assert.deepEqual(names(make(MAX_STRUCTURED_CONFIG_DEPTH - 1)), [
        "Orders",
      ]);
      assert.match(
        refusal(make(MAX_STRUCTURED_CONFIG_DEPTH)),
        /nested too deeply \(limit: 100 levels\)/,
      );
      assert.match(refusal(make(50_000)), /nested too deeply/);
    });
  }

  it("counts the levels below an alias from where the alias stands", () => {
    const half = 60;
    const raw =
      `deep: &d ${"[".repeat(half)}1${"]".repeat(half)}\n` +
      `deeper: ${"[".repeat(half)}*d${"]".repeat(half)}\n${CONTEXTS}`;
    assert.match(refusal(raw), /nested too deeply/);
  });
});

describe("parseStructuredConfig — the reserved key __proto__", () => {
  it.each([
    [
      "in JSON",
      '{"bounded_contexts":[{"name":"Orders"}],"use_cases":{"__proto__":[]}}',
      "use_cases.__proto__",
    ],
    [
      "inside a list",
      `${CONTEXTS}    aggregates:\n      - { name: Order, __proto__: {} }\n`,
      "bounded_contexts[0].aggregates[0].__proto__",
    ],
    [
      "in a later document",
      `project: p\n---\n__proto__: { a: 1 }\n---\n${CONTEXTS}`,
      "__proto__",
    ],
    [
      "spelled as a list key",
      `${CONTEXTS}extra:\n  ? [__proto__]\n  : { a: 1 }\n`,
      "extra.__proto__",
    ],
  ])("is refused %s, with its place", (_title, raw, place) => {
    assert.ok(refusal(raw).includes(`key "__proto__" (at "${place}")`));
  });
});

describe("sanitizePseudoYaml — long lines", () => {
  it("reads a line of open brackets in one pass", () => {
    const line = `- ${"(".repeat(MAX_STRUCTURED_CONFIG_CHARS - 2)}`;
    const started = performance.now();
    assert.equal(sanitizePseudoYaml(line), line);
    assert.ok(performance.now() - started < 4_000);
  });

  it("still takes the arguments from the first bracket to the first close", () => {
    assert.equal(sanitizePseudoYaml("- a(b: C) d(e)"), '- "a(b: C) d(e)"');
    assert.equal(sanitizePseudoYaml("- a((b: C)"), '- "a((b: C)"');
    assert.equal(sanitizePseudoYaml("- a) (b"), "- a) (b");
    assert.equal(sanitizePseudoYaml("- a(b) (c: D)"), "- a(b) (c: D)");
  });
});

describe("parseStructuredConfig — context count", () => {
  const withContexts = (count: number) =>
    "bounded_contexts:\n" +
    Array.from({ length: count }, (_, i) => `  - name: Context${i}\n`).join("");

  it("accepts the limit and refuses one context more", () => {
    assert.equal(
      names(withContexts(MAX_STRUCTURED_CONFIG_CONTEXTS)).length,
      MAX_STRUCTURED_CONFIG_CONTEXTS,
    );
    assert.match(
      refusal(withContexts(MAX_STRUCTURED_CONFIG_CONTEXTS + 1)),
      /too many bounded contexts: 65 \(limit: 64\)/,
    );
  });

  it("counts the contexts of the manifest dialect", () => {
    const raw =
      "contexts:\n" +
      Array.from({ length: 65 }, (_, i) => `  - name: Context${i}\n`).join("");
    assert.match(refusal(raw), /too many bounded contexts/);
  });

  it("does not count entries without a name", () => {
    const raw = withContexts(MAX_STRUCTURED_CONFIG_CONTEXTS) + "  - {}\n";
    assert.equal(names(raw).length, MAX_STRUCTURED_CONFIG_CONTEXTS);
  });
});
