import { describe, it, expect } from "vitest";
import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import { ExecuteStructuredConfigGenerationUseCase } from "../../../../src/application/use-cases/staged-generation/execute-structured-config-generation.use-case";

// Characterisation of everything a caller observes around Stage 7: each callback
// in order, then the repair summary and the report. Timings are left out.

const transactionManager = {
  begin: () => ({ id: "tx" }),
  transition: () => ({ id: "tx" }),
  rollback: () => null,
} as unknown as TransactionManagerPort;

function streaming(
  item: { success: boolean; value?: string; error?: unknown },
  model?: string,
): SendStructuredRequestPort {
  return {
    sendRequest: async () => ({ success: true, value: { content: "" } }),
    streamStructuredRequest: (request: {
      onModelResolved?: (info: unknown) => void;
    }) => {
      if (model) request?.onModelResolved?.({ model });
      async function* gen() {
        yield item;
      }
      return gen();
    },
  } as unknown as SendStructuredRequestPort;
}

const judge = streaming({
  success: true,
  value:
    '{"type":"error","rule":"R05","message":"Inbound port lacks an adapter"}\n{"type":"result","passed":false}\n',
});

const spec = [
  "bounded_contexts:",
  "  - name: orders",
  "    layers:",
  "      application:",
  "        ports:",
  "          in: [PlaceOrderPort]",
  "          out: [StockRepositoryPort]",
  "      infrastructure:",
  "        adapters: [StockAdapter]",
  "use_cases: {}",
  "context_mappings: []",
  "",
].join("\n");

const TIMING = /duration|elapsed|time|latency|Ms$|At$/i;
const stable = (value: unknown): string =>
  JSON.stringify(value, (key, v) => (TIMING.test(key) ? undefined : v));

async function record(reviewer: SendStructuredRequestPort): Promise<string[]> {
  const useCase = new ExecuteStructuredConfigGenerationUseCase(
    judge,
    transactionManager,
    undefined,
    undefined,
    reviewer,
    undefined,
    { newGenerationId: () => "generation" },
  );
  const log: string[] = [];
  const result = await useCase.execute(spec, {
    onProgress: (stage) => log.push(`progress ${stage}`),
    onError: (stage, error) => log.push(`error ${stage} ${error}`),
    onChunk: (chunk) => log.push(`chunk ${chunk}`),
    onStageTelemetry: (t) => log.push(`telemetry ${stable(t)}`),
    onManifestReady: () => log.push("manifest ready"),
  });
  if (!result.success) return [...log, "failed"];
  return [
    ...log,
    `repair ${stable(result.repair)}`,
    `validation ${stable(result.validation)}`,
  ];
}

const ops = (json: string) =>
  streaming({ success: true, value: json }, "openai/gpt-4o");

describe("Stage 7 callback sequence", () => {
  it("is unchanged for an accepted repair", async () => {
    expect(
      await record(
        ops(
          '[{"op":"add-adapter","context":"orders","name":"PlaceOrderAdapter"}]',
        ),
      ),
    ).toMatchInlineSnapshot(`
      [
        "progress 0",
        "progress 0",
        "progress 1",
        "progress 1",
        "progress 2",
        "telemetry {"stage":2,"label":"Context Classification","usedLLM":false,"retryCount":0,"inputTokensEstimate":0,"outputTokensActual":0,"servedFromCache":false,"summary":"Classified 1 accepted contexts, 1 flagged for type review","generationId":"generation"}",
        "progress 2",
        "progress 3",
        "chunk Stage 3 · Port Mapping (pre-defined — skipping AI)",
        "progress 3",
        "progress 4",
        "chunk Stage 4 · Adapter Assignment (pre-defined — skipping AI)",
        "progress 4",
        "progress 5",
        "progress 5",
        "manifest ready",
        "progress 6",
        "chunk Stage 6 · Validation Review",
        "chunk Reviewing assembled manifest for DDD violations and consistency issues…",
        "chunk 1 error found, 2 warnings",
        "telemetry {"stage":6,"label":"Validation Review","usedLLM":true,"retryCount":0,"inputTokensEstimate":205,"outputTokensActual":27,"servedFromCache":false,"summary":"Validation failed: 1 errors, 2 warnings"}",
        "progress 6",
        "chunk Stage 6 found 1 error — handing off to the reviewer model for Stage 7 verify-and-repair",
        "chunk Stage 7 · Repairing on the reviewer model — 1 error to resolve…",
        "chunk Stage 7 · Repair complete",
        "telemetry {"stage":7,"label":"Manifest Repair","usedLLM":true,"retryCount":0,"inputTokensEstimate":182,"outputTokensActual":17,"servedFromCache":false,"summary":"Repair edits emitted (1 finding targeted)","modelName":"openai/gpt-4o"}",
        "chunk Stage 7 · Applying repair edits…",
        "chunk Stage 7 · Applied 1 edit · repaired 1 of 1 structural finding — 0 remain",
        "repair {"attempted":true,"applied":true,"errorsBefore":1,"errorsAfter":0,"warningsBefore":0,"warningsAfter":0}",
        "validation {"errors":[],"warnings":["[R16] orders/PlaceOrderPort: Port description is trivial: \\"PlaceOrder\\"","[R16] orders/StockRepositoryPort: Port description is trivial: \\"StockRepository\\""],"passed":true}",
      ]
    `);
  });

  it("is unchanged for a rejected repair", async () => {
    expect(
      await record(
        ops(
          '[{"op":"add-out-port","context":"orders","name":"AuditRepositoryPort"}]',
        ),
      ),
    ).toMatchInlineSnapshot(`
      [
        "progress 0",
        "progress 0",
        "progress 1",
        "progress 1",
        "progress 2",
        "telemetry {"stage":2,"label":"Context Classification","usedLLM":false,"retryCount":0,"inputTokensEstimate":0,"outputTokensActual":0,"servedFromCache":false,"summary":"Classified 1 accepted contexts, 1 flagged for type review","generationId":"generation"}",
        "progress 2",
        "progress 3",
        "chunk Stage 3 · Port Mapping (pre-defined — skipping AI)",
        "progress 3",
        "progress 4",
        "chunk Stage 4 · Adapter Assignment (pre-defined — skipping AI)",
        "progress 4",
        "progress 5",
        "progress 5",
        "manifest ready",
        "progress 6",
        "chunk Stage 6 · Validation Review",
        "chunk Reviewing assembled manifest for DDD violations and consistency issues…",
        "chunk 1 error found, 2 warnings",
        "telemetry {"stage":6,"label":"Validation Review","usedLLM":true,"retryCount":0,"inputTokensEstimate":205,"outputTokensActual":27,"servedFromCache":false,"summary":"Validation failed: 1 errors, 2 warnings"}",
        "progress 6",
        "chunk Stage 6 found 1 error — handing off to the reviewer model for Stage 7 verify-and-repair",
        "chunk Stage 7 · Repairing on the reviewer model — 1 error to resolve…",
        "chunk Stage 7 · Repair complete",
        "telemetry {"stage":7,"label":"Manifest Repair","usedLLM":true,"retryCount":0,"inputTokensEstimate":182,"outputTokensActual":18,"servedFromCache":false,"summary":"Repair edits emitted (1 finding targeted)","modelName":"openai/gpt-4o"}",
        "chunk Stage 7 · Applying repair edits…",
        "chunk Stage 7 · 1 edit applied but findings not reduced (2 after vs 1 before) — keeping the original. before 2p/1a, after 3p/1a",
        "repair {"attempted":true,"applied":false,"errorsBefore":1,"errorsAfter":2,"warningsBefore":0,"warningsAfter":0}",
        "validation {"errors":["[R05] Inbound port 'PlaceOrderPort' in 'orders' has 0 adapters (expected 1)."],"warnings":["[R16] orders/PlaceOrderPort: Port description is trivial: \\"PlaceOrder\\"","[R16] orders/StockRepositoryPort: Port description is trivial: \\"StockRepository\\""],"passed":false}",
      ]
    `);
  });

  it("is unchanged when the repair call fails", async () => {
    expect(
      await record(
        streaming({ success: false, error: new Error("model unavailable") }),
      ),
    ).toMatchInlineSnapshot(`
      [
        "progress 0",
        "progress 0",
        "progress 1",
        "progress 1",
        "progress 2",
        "telemetry {"stage":2,"label":"Context Classification","usedLLM":false,"retryCount":0,"inputTokensEstimate":0,"outputTokensActual":0,"servedFromCache":false,"summary":"Classified 1 accepted contexts, 1 flagged for type review","generationId":"generation"}",
        "progress 2",
        "progress 3",
        "chunk Stage 3 · Port Mapping (pre-defined — skipping AI)",
        "progress 3",
        "progress 4",
        "chunk Stage 4 · Adapter Assignment (pre-defined — skipping AI)",
        "progress 4",
        "progress 5",
        "progress 5",
        "manifest ready",
        "progress 6",
        "chunk Stage 6 · Validation Review",
        "chunk Reviewing assembled manifest for DDD violations and consistency issues…",
        "chunk 1 error found, 2 warnings",
        "telemetry {"stage":6,"label":"Validation Review","usedLLM":true,"retryCount":0,"inputTokensEstimate":205,"outputTokensActual":27,"servedFromCache":false,"summary":"Validation failed: 1 errors, 2 warnings"}",
        "progress 6",
        "chunk Stage 6 found 1 error — handing off to the reviewer model for Stage 7 verify-and-repair",
        "chunk Stage 7 · Repairing on the reviewer model — 1 error to resolve…",
        "chunk Stage 7 · Repair model call failed — keeping the original manifest",
        "repair {"attempted":true,"applied":false,"errorsBefore":1,"errorsAfter":1,"warningsBefore":0,"warningsAfter":0}",
        "validation {"errors":["[R05] Inbound port 'PlaceOrderPort' in 'orders' has 0 adapters (expected 1)."],"warnings":["[R16] orders/PlaceOrderPort: Port description is trivial: \\"PlaceOrder\\"","[R16] orders/StockRepositoryPort: Port description is trivial: \\"StockRepository\\""],"passed":false}",
      ]
    `);
  });
});
