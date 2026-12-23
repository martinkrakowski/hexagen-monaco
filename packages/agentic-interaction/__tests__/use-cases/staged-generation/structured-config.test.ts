import { describe, it, test } from "vitest";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_STRUCTURED_CONFIG_CHARS,
  parseStructuredConfig,
  StructuredConfigShapeError,
  buildDomainAnalysisFromConfig,
  buildClassificationFromConfig,
  buildContextMappingsFromConfig,
  deriveOutboundPortsFromConfig,
  ExecuteStructuredConfigGenerationUseCase,
  inferContextType,
  StructuredConfigContext,
} from "../../../src/application/use-cases/staged-generation/execute-structured-config-generation.use-case";

const fixturesDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);
const yamlPath = path.join(fixturesDir, "krakowski-portal.yaml");
const jsonPath = path.join(fixturesDir, "krakowski-portal.json");

test("parseStructuredConfig: valid YAML returns StructuredConfig with 7 contexts", () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  const config = parseStructuredConfig(yaml);
  assert.strictEqual(config.bounded_contexts.length, 7);
  assert.strictEqual(config.project, "krakowski-portal");
});

test("parseStructuredConfig: valid JSON equivalent returns same result as YAML", () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  const json = fs.readFileSync(jsonPath, "utf-8");
  const yamlConfig = parseStructuredConfig(yaml);
  const jsonConfig = parseStructuredConfig(json);
  assert.strictEqual(
    yamlConfig.bounded_contexts.length,
    jsonConfig.bounded_contexts.length,
  );
  assert.strictEqual(yamlConfig.project, jsonConfig.project);
});

test("parseStructuredConfig: YAML with missing bounded_contexts throws StructuredConfigShapeError", () => {
  const invalidYaml = "project: test";
  assert.throws(
    () => parseStructuredConfig(invalidYaml),
    StructuredConfigShapeError,
  );
});

test("parseStructuredConfig: empty bounded_contexts throws StructuredConfigShapeError", () => {
  const invalidYaml = "project: test\nbounded_contexts: []";
  assert.throws(
    () => parseStructuredConfig(invalidYaml),
    StructuredConfigShapeError,
  );
});

test("parseStructuredConfig: completely invalid YAML throws descriptive error", () => {
  const invalidYaml = "{{ invalid yaml {{";
  assert.throws(() => parseStructuredConfig(invalidYaml), /Failed to parse/);
});

test("parseStructuredConfig: YAML without YAML prefix (JSON string) parsed as YAML", () => {
  const jsonString =
    '{"project": "test", "bounded_contexts": [{"name": "Test", "type": "core"}]}';
  const config = parseStructuredConfig(jsonString);
  assert.strictEqual(config.project, "test");
  assert.strictEqual(config.bounded_contexts.length, 1);
});

test("parseStructuredConfig: multi-document YAML with disjoint top-level keys merges", () => {
  const multiDoc = `project: krakowski-portal
---
apps:
  - name: web
    framework: nextjs
---
bounded_contexts:
  - name: IdentityAccess
    type: core
`;
  const config = parseStructuredConfig(multiDoc);
  assert.strictEqual(config.project, "krakowski-portal");
  assert.strictEqual(config.apps?.length, 1);
  assert.strictEqual(config.apps?.[0].name, "web");
  assert.strictEqual(config.bounded_contexts.length, 1);
  assert.strictEqual(config.bounded_contexts[0].name, "IdentityAccess");
});

test("parseStructuredConfig: multi-document YAML where first doc has bounded_contexts", () => {
  const multiDoc = `bounded_contexts:
  - name: First
    type: core
---
apps:
  - name: web
`;
  const config = parseStructuredConfig(multiDoc);
  assert.strictEqual(config.bounded_contexts.length, 1);
  assert.strictEqual(config.apps?.length, 1);
});

test("parseStructuredConfig: multi-document YAML with conflicting top-level keys throws", () => {
  const conflicting = `project: foo
bounded_contexts:
  - name: A
    type: core
---
project: bar
`;
  // Refusing to silently override is safer than picking a winner.
  assert.throws(
    () => parseStructuredConfig(conflicting),
    /Failed to parse|StructuredConfigShapeError/,
  );
});

test("parseStructuredConfig: multi-document YAML where no doc has bounded_contexts throws", () => {
  const noContexts = `project: foo
---
apps:
  - name: web
`;
  assert.throws(
    () => parseStructuredConfig(noContexts),
    StructuredConfigShapeError,
  );
});

describe("deriveOutboundPortsFromConfig", () => {
  const baseConfig = parseStructuredConfig(`
bounded_contexts:
  - name: IdentityAccess
    type: core
    aggregates:
      - name: User
        root: true
    events_published:
      - UserRegistered
      - UserRoleChanged
  - name: NotificationDelivery
    type: supporting
    aggregates:
      - name: Notification
        root: true
    value_objects:
      - name: DeliveryChannel
        underlying: enum
        values: [email, in_app]
  - name: ProjectDelivery
    type: core
    aggregates:
      - name: Project
        root: true
      - name: Milestone
        root: false
        parent: Project
  - name: Empty
    type: generic
`);

  it("derives one repository port per aggregate root", () => {
    const ports = deriveOutboundPortsFromConfig(baseConfig, "ProjectDelivery");
    const repoPorts = ports.filter((p) => p.type === "repository");
    // Project (root) gets a repo; Milestone (root:false) does not.
    assert.strictEqual(repoPorts.length, 1);
    assert.strictEqual(repoPorts[0].name, "ProjectRepositoryPort");
    assert.strictEqual(repoPorts[0].forAggregate, "Project");
  });

  it("adds a publisher port when events_published is non-empty", () => {
    const ports = deriveOutboundPortsFromConfig(baseConfig, "IdentityAccess");
    const pub = ports.find((p) => p.type === "publisher");
    assert.ok(pub, "expected a publisher port");
    assert.strictEqual(pub.name, "UserEventPublisherPort");
    assert.match(pub.description, /UserRegistered/);
  });

  it("omits the publisher port when events_published is empty", () => {
    const ports = deriveOutboundPortsFromConfig(
      baseConfig,
      "NotificationDelivery",
    );
    assert.strictEqual(ports.filter((p) => p.type === "publisher").length, 0);
  });

  it("derives one notifier port per channel enum value (DeliveryChannel)", () => {
    const ports = deriveOutboundPortsFromConfig(
      baseConfig,
      "NotificationDelivery",
    );
    const notifiers = ports.filter((p) => p.type === "notifier");
    assert.deepStrictEqual(notifiers.map((p) => p.name).sort(), [
      "EmailNotifierPort",
      "InAppNotifierPort",
    ]);
  });

  it("returns the full expected port set for notification-delivery", () => {
    const ports = deriveOutboundPortsFromConfig(
      baseConfig,
      "NotificationDelivery",
    );
    // 1 repository (Notification) + 0 publishers + 2 notifiers (email, in_app)
    assert.strictEqual(ports.length, 3);
    assert.deepStrictEqual(ports.map((p) => p.name).sort(), [
      "EmailNotifierPort",
      "InAppNotifierPort",
      "NotificationRepositoryPort",
    ]);
  });

  it("returns [] for contexts with no aggregates, no events, no channels", () => {
    const ports = deriveOutboundPortsFromConfig(baseConfig, "Empty");
    assert.deepStrictEqual(ports, []);
  });

  it("returns [] for an unknown context name", () => {
    const ports = deriveOutboundPortsFromConfig(baseConfig, "DoesNotExist");
    assert.deepStrictEqual(ports, []);
  });
});

test("parseStructuredConfig: large input scales linearly", () => {
  const baseYaml =
    "project: large-test\nbounded_contexts:\n  - name: TestContext\n    type: core\n";
  const makeYaml = (chars: number): string =>
    baseYaml + " ".repeat(Math.max(0, chars - baseYaml.length));
  // Two purposes. (A) is an absolute WALL-time cap on the small input,
  // checked FIRST: a quadratic parser is slow in wall time too and fails
  // here fast, never reaching the growth measurement. (B) is the growth
  // law: the least-squares slope of log(CPU-time minimum) against
  // log(size) over five sizes (a 16x span). The parser refuses input over
  // MAX_STRUCTURED_CONFIG_CHARS, so the largest size is that limit and each
  // timed sample parses its input REPEATS times: the same number of
  // characters per sample as one parse of 400k -> 6.4M, the sizes the
  // measurements below were made with. Shown on this
  // machine, minimum of 7 samples per size: the parser is linear — CPU
  // slopes of 0.966-1.060 over five runs with all 8 cores loaded by
  // background spinners, and 0.972-1.166 over three unloaded runs.
  // Why CPU time: the old two-point WALL-clock test read exponents of
  // 1.74-1.98 inside the full test run. Loading the lane host with
  // spinners did not reproduce that (wall and CPU slopes both stayed
  // near 1). The full test run on the Mac verification host did: in one
  // run the wall minima were 2.37, 4.68, 9.33, 32.42 and 149.87 ms for
  // the five sizes while the CPU minima were 2.37, 4.67, 9.32, 18.95 and
  // 38.05 ms (slope 1.003). The large parses never got an undisturbed
  // wall-clock window in 7 samples; their CPU cost was exactly linear.
  // If this test fails, its message carries BOTH clocks per size: a curve
  // that bends in wall time only is the machine, one that bends in CPU
  // time is the parser (or the collector).
  const REPEATS = 32;
  const ABS_SMALL = MAX_STRUCTURED_CONFIG_CHARS / 16;
  const CAP_SMALL_MS = 500;
  const SIZES = [1, 2, 4, 8, 16].map((n) => n * ABS_SMALL); // 16x span
  // (B) bound, chosen from the measured CPU slopes: 1.35 sits clearly
  // above the highest slope the linear parser showed (1.166, unloaded)
  // and clearly below 1.5, where an n^1.5 term with a sizeable constant
  // lands: an n^1.5 burn sized to ~300 ms at 400k (still under (A)'s cap)
  // fitted 1.53 and failed this bound; one sized to ~30 ms fitted 1.42
  // and also failed.
  const BOUND = 1.35;
  const SAMPLES = 7;
  // One seam so a mutant check can re-point every warm-up and timed parse
  // at a wrapped parser without touching the measurement below.
  const measureParse = (input: string) => {
    let config = parseStructuredConfig(input);
    for (let i = 1; i < REPEATS; i++) config = parseStructuredConfig(input);
    return config;
  };
  const sample = (chars: number, stopAboveMs: number) => {
    const input = makeYaml(chars); // built ONCE outside the timed region
    measureParse(input); // warm-up, not measured
    let bestWall = Infinity;
    let bestCpu = Infinity;
    for (let n = 1; n <= SAMPLES; ++n) {
      const t0 = performance.now();
      const c0 = process.cpuUsage();
      measureParse(input);
      const d = process.cpuUsage(c0);
      const wall = performance.now() - t0;
      const cpu = (d.user + d.system) / 1000; // us -> ms
      if (wall < bestWall) bestWall = wall;
      if (cpu < bestCpu) bestCpu = cpu;
      // Stop early only when the WALL minimum so far is over the limit
      // after at least two samples: one slow sample may be the scheduler
      // or the collector.
      if (n >= 2 && bestWall > stopAboveMs) break;
    }
    return { wall: bestWall, cpu: bestCpu };
  };
  // (A) FIRST: assert the small input on WALL time before touching any
  // larger size, so a quadratic implementation fails fast and never runs
  // the growth law.
  const small = sample(ABS_SMALL, CAP_SMALL_MS);
  assert.ok(
    small.wall < CAP_SMALL_MS,
    `small wall=${small.wall}ms >= cap ${CAP_SMALL_MS}ms`,
  );
  // (B) the growth law: per size the MINIMUM of 7 CPU-time samples, no
  // early stop — one slow sample on a loaded machine must not become the
  // minimum. ABS_SMALL is NOT sampled twice: (A)'s run is reused, and its CPU
  // minimum is (B)'s first value. Every size parses for at least several
  // milliseconds, so the coarse resolution of process.cpuUsage() cannot
  // dominate the fit.
  const cpuMins = [small.cpu];
  const wallMins = [small.wall];
  for (const size of SIZES.slice(1)) {
    const s = sample(size, Number.POSITIVE_INFINITY);
    cpuMins.push(s.cpu);
    wallMins.push(s.wall);
  }
  const xs = SIZES.map((s) => Math.log(s));
  const ys = cpuMins.map((m) => Math.log(m));
  const n = xs.length;
  const sx = xs.reduce((a, b) => a + b, 0);
  const sy = ys.reduce((a, b) => a + b, 0);
  const sxy = xs.reduce((a, x, i) => a + x * ys[i], 0);
  const sxx = xs.reduce((a, x) => a + x * x, 0);
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const cpuText = cpuMins.map((m) => m.toFixed(2)).join(",");
  const wallText = wallMins.map((m) => m.toFixed(2)).join(",");
  console.log(
    `[PSC] sizes=${SIZES.join(",")} wallMins=${wallText}ms cpuMins=${cpuText}ms slope=${slope.toFixed(3)}`,
  );
  assert.ok(
    slope < BOUND,
    `fitted exponent ${slope.toFixed(3)} >= ${BOUND} (sizes=${SIZES.join(",")} cpuMins=${cpuText}ms wallMins=${wallText}ms)`,
  );
  // Correctness on the largest input is preserved from the original assertion.
  assert.strictEqual(
    measureParse(makeYaml(MAX_STRUCTURED_CONFIG_CHARS)).bounded_contexts.length,
    1,
  );
  // What this GIVES UP: a term with a small constant (n log n, or a small
  // n^1.5 term) passes; the largest input is the length limit; and it
  // asserts no absolute time on the large input — only the small-input
  // cap (A) and the growth law (B).
}, 30_000);

// P18.3: buildDomainAnalysisFromConfig tests
describe("buildDomainAnalysisFromConfig with krakowski fixture", () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  const krakowskiConfig = parseStructuredConfig(yaml);
  const result = buildDomainAnalysisFromConfig(krakowskiConfig);

  it("produces 7 subdomains", () => {
    assert.strictEqual(result.subdomains.length, 7);
  });

  it("identifies User as aggregate root in IdentityAccess", () => {
    const ar = (result as any).aggregateRoots.find(
      (a: any) => a.name === "User",
    );
    assert.strictEqual(ar?.subdomain, "IdentityAccess");
    assert.ok(ar?.identityFields?.includes("id"));
  });

  it("identifies OnboardingState as entity in CustomerOnboarding", () => {
    const e = (result as any).entities.find(
      (e: any) => e.name === "OnboardingState",
    );
    assert.strictEqual(e?.parentAggregate, "Customer");
  });

  it("produces value objects with rules", () => {
    const money = (result as any).valueObjects.find(
      (vo: any) => vo.name === "Money",
    );
    assert.ok(money);
  });

  it("produces InvoicePaid as a domain event emitted by InvoicingBilling", () => {
    const ev = (result as any).domainEvents.find(
      (e: any) => e.name === "InvoicePaid",
    );
    assert.strictEqual(ev?.emitter, "InvoicingBilling");
  });

  it("produces use cases with actor information", () => {
    const uc = (result as any).useCases.find(
      (uc: any) => uc.name === "RegisterUser",
    );
    assert.strictEqual(uc?.actor, "system");
    assert.strictEqual(uc?.subdomain, "IdentityAccess");
  });
});

// P18.4: buildClassificationFromConfig tests
describe("buildClassificationFromConfig with krakowski fixture", () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  const krakowskiConfig = parseStructuredConfig(yaml);
  const analysis = buildDomainAnalysisFromConfig(krakowskiConfig);
  const result = buildClassificationFromConfig(krakowskiConfig, analysis);

  it("produces 7 accepted contexts", () => {
    assert.strictEqual(result.accepted.length, 7);
    assert.strictEqual(result.rejected.length, 0);
    assert.strictEqual(result.uncertain.length, 0);
  });

  it("classifies NotificationDelivery as supporting", () => {
    const ctx = result.accepted.find(
      (c: any) => c.name === "NotificationDelivery",
    );
    assert.strictEqual(ctx?.type, "supporting");
  });

  it("classifies InvoicingBilling as core", () => {
    const ctx = result.accepted.find((c: any) => c.name === "InvoicingBilling");
    assert.strictEqual(ctx?.type, "core");
  });

  it("populates responsibility from config", () => {
    const ctx = result.accepted.find((c: any) => c.name === "ProjectDelivery");
    assert.ok(ctx?.responsibility?.includes("Project lifecycle"));
  });

  it("populates aggregateRoots for InvoicingBilling", () => {
    const ctx = result.accepted.find((c: any) => c.name === "InvoicingBilling");
    assert.ok(ctx?.aggregateRoots?.includes("Invoice"));
  });

  it("populates eventsPublished", () => {
    const ctx = result.accepted.find(
      (c: any) => c.name === "PaymentProcessing",
    );
    assert.ok(ctx?.eventsPublished?.includes("PaymentReceived"));
  });
});

// P18.5: buildContextMappingsFromConfig tests
describe("buildContextMappingsFromConfig with krakowski fixture", () => {
  const yaml = fs.readFileSync(yamlPath, "utf-8");
  const krakowskiConfig = parseStructuredConfig(yaml);

  it("produces 14 context mappings for krakowski", () => {
    const mappings = buildContextMappingsFromConfig(krakowskiConfig);
    assert.strictEqual(mappings.length, 14);
  });

  it("preserves pattern and mechanism", () => {
    const krakowskiConfig = parseStructuredConfig(
      fs.readFileSync(yamlPath, "utf-8"),
    );
    const mapping = buildContextMappingsFromConfig(krakowskiConfig).find(
      (m: any) =>
        m.upstream === "Stripe" && m.downstream === "PaymentProcessing",
    );
    assert.strictEqual(mapping?.pattern, "OHS_ACL");
    assert.strictEqual(mapping?.mechanism, "webhook");
  });
});

describe("ExecuteStructuredConfigGenerationUseCase", () => {
  const validYaml = fs.readFileSync(yamlPath, "utf-8");

  const mockLLMAdapter = {
    sendRequest: async () => ({
      success: true as const,
      value: {
        id: "test-response-1",
        modelId: "qwen-coder-3b" as any,
        content: JSON.stringify({ type: "result", passed: true }),
        finishReason: "stop" as const,
        timestamp: Date.now(),
      },
    }),
    streamStructuredRequest: async function* () {
      yield {
        success: true,
        value: JSON.stringify({ type: "result", passed: true }),
      };
    },
  } as any;

  const mockTransactionManager = {
    begin: (intentId: string) => ({
      id: `txn-${intentId}`,
      intentId,
      status: "pending" as const,
    }),
    transition: () => null,
    get: () => null,
    list: () => [],
    commit: () => null,
    rollback: () => null,
    fail: () => null,
    compareAndSetStatus: () => null,
  } as any;

  test("fails with invalid YAML", async () => {
    const invalidYaml = "not: valid: yaml: [";
    const useCase = new ExecuteStructuredConfigGenerationUseCase(
      mockLLMAdapter,
      mockTransactionManager,
    );
    const result = await useCase.execute(invalidYaml);
    assert.strictEqual(result.success, false);
    assert.ok(result.error);
  });

  test("fails with missing bounded_contexts", async () => {
    const yamlWithoutContexts = "projectName: test";
    const useCase = new ExecuteStructuredConfigGenerationUseCase(
      mockLLMAdapter,
      mockTransactionManager,
    );
    const result = await useCase.execute(yamlWithoutContexts);
    assert.strictEqual(result.success, false);
    assert.ok(
      result.error instanceof Error &&
        result.error.message.includes("bounded_contexts"),
    );
  });

  test("fails when LLM fails during Stage 3", async () => {
    let callCount = 0;
    const failAtStage3Adapter = {
      streamStructuredRequest: async function* () {
        callCount++;
        if (callCount >= 3) {
          yield { success: false, error: "LLM failure at Stage 3" };
          return;
        }
        yield { success: true, value: JSON.stringify({}) };
      },
      sendRequest: async () => ({
        success: false,
        error: new Error("LLM failure at Stage 3"),
      }),
    } as any;

    const useCase = new ExecuteStructuredConfigGenerationUseCase(
      failAtStage3Adapter,
      mockTransactionManager,
    );
    const result = await useCase.execute(validYaml);
    assert.strictEqual(result.success, false);
    assert.ok(result.error);
  });

  test("returns result on repeated execution", async () => {
    const useCase = new ExecuteStructuredConfigGenerationUseCase(
      mockLLMAdapter,
      mockTransactionManager,
    );
    const result1 = await useCase.execute(validYaml);
    assert.strictEqual(result1.success, true);
    const result2 = await useCase.execute(validYaml);
    assert.strictEqual(result2.success, true);
  });
});

describe("inferContextType — heuristic edge cases (Phase 1 Heuristic)", () => {
  const ctx = (name: string, responsibility: string) =>
    ({
      name,
      responsibility,
      aggregates: [],
    }) as unknown as StructuredConfigContext;

  it("'shared files' must NOT be shared-kernel", () => {
    assert.strictEqual(
      inferContextType(
        ctx(
          "DocumentVault",
          "Contracts, shared files, scoped Supabase Storage",
        ),
      ),
      "supporting",
    );
  });

  // PRESERVED — phrase-level matches must continue to work
  it("'Shared Kernel for X' classifies as shared-kernel", () => {
    assert.strictEqual(
      inferContextType(
        ctx("BillingTerms", "Shared Kernel for billing terminology"),
      ),
      "shared-kernel",
    );
  });

  it("'Cross-cutting concerns' classifies as shared-kernel", () => {
    assert.strictEqual(
      inferContextType(ctx("CrossCutting", "Cross-cutting concerns")),
      "shared-kernel",
    );
  });

  it("bare 'common utilities' falls through to 'core' (default)", () => {
    assert.strictEqual(
      inferContextType(ctx("Utilities", "Common utilities module")),
      "core",
    );
  });

  it("literal 'shared-kernel' classifies as shared-kernel", () => {
    assert.strictEqual(
      inferContextType(ctx("CoreShared", "shared-kernel context")),
      "shared-kernel",
    );
  });

  it("literal 'shared_kernel' classifies as shared-kernel", () => {
    assert.strictEqual(
      inferContextType(ctx("CoreShared2", "shared_kernel context")),
      "shared-kernel",
    );
  });
});
