import { test, describe } from "vitest";
import assert from "node:assert";
import {
  ExecuteManifestRepairUseCase,
  MAX_REPAIR_OUTPUT_CHARS,
} from "../../../src/application/use-cases/staged-generation/execute-manifest-repair.use-case";
import type { SendStructuredRequestPort } from "@hexagen/local-llm/client";
import { StageMaxRetriesError } from "../../../src/domain/errors/stage-errors";
import type { StageTelemetry } from "../../../src/domain/value-objects/stage-telemetry";

function createMockReviewerPort(
  streamFn: () => AsyncIterable<{
    success: boolean;
    value?: string;
    error?: unknown;
  }>,
  resolvedModel?: string,
): SendStructuredRequestPort {
  return {
    sendRequest: async () => ({ success: true as const, value: {} }),
    streamStructuredRequest: (request: {
      onModelResolved?: (i: unknown) => void;
    }) => {
      if (resolvedModel && request?.onModelResolved) {
        request.onModelResolved({ model: resolvedModel });
      }
      return streamFn();
    },
  } as unknown as SendStructuredRequestPort;
}

async function* successStream(content: string) {
  yield { success: true, value: content };
}
async function* errorStream(error: unknown) {
  yield { success: false, error };
}

const report = {
  errors: ["[R01] Context 'payment-gateway' violates R01: banned token."],
  warnings: ["[R16] billing/ChargePort: weak description"],
};
const opsOutput =
  '[{"op":"rename-context","from":"payment-gateway","to":"billing"}]';

describe("ExecuteManifestRepairUseCase", () => {
  test("returns the op-list text from the reviewer stream", async () => {
    const port = createMockReviewerPort(() => successStream(opsOutput));
    const useCase = new ExecuteManifestRepairUseCase(port);
    const result = await useCase.execute(
      "bounded_contexts:\n  - name: payment-gateway\n",
      report,
    );
    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.strictEqual(result.value, opsOutput.trim());
    }
  });

  test("strips markdown code fences the model may wrap the op-list in", async () => {
    const fenced = "```json\n" + opsOutput + "\n```\n";
    const port = createMockReviewerPort(() => successStream(fenced));
    const useCase = new ExecuteManifestRepairUseCase(port);
    const result = await useCase.execute("x", report);
    assert.strictEqual(result.success, true);
    if (result.success) {
      assert.ok(!result.value.includes("```"));
      assert.match(result.value, /rename-context/);
    }
  });

  test("emits Stage-7 telemetry carrying the served model name", async () => {
    const telemetry: StageTelemetry[] = [];
    const port = createMockReviewerPort(
      () => successStream(opsOutput),
      "openai/gpt-4o",
    );
    const useCase = new ExecuteManifestRepairUseCase(port);
    await useCase.execute("x", report, undefined, (t) => telemetry.push(t));
    assert.strictEqual(telemetry.length, 1);
    assert.strictEqual(telemetry[0].stage, 7);
    assert.strictEqual(telemetry[0].label, "Manifest Repair");
    assert.strictEqual(telemetry[0].usedLLM, true);
    assert.strictEqual(telemetry[0].modelName, "openai/gpt-4o");
  });

  test("fails when the reviewer stream errors", async () => {
    const port = createMockReviewerPort(() =>
      errorStream(new Error("reviewer down")),
    );
    const useCase = new ExecuteManifestRepairUseCase(port);
    const result = await useCase.execute("x", report);
    assert.strictEqual(result.success, false);
  });

  test("fails (StageMaxRetriesError) when the repair output is empty", async () => {
    const port = createMockReviewerPort(() => successStream("```\n```\n"));
    const useCase = new ExecuteManifestRepairUseCase(port);
    const result = await useCase.execute("x", report);
    assert.strictEqual(result.success, false);
    if (!result.success) {
      assert.ok(result.error instanceof StageMaxRetriesError);
    }
  });

  test("returns an output of exactly the length limit", async () => {
    const half = "x".repeat(MAX_REPAIR_OUTPUT_CHARS / 2);
    const port = createMockReviewerPort(async function* () {
      yield { success: true, value: half };
      yield { success: true, value: half };
    });
    const result = await new ExecuteManifestRepairUseCase(port).execute(
      "x",
      report,
    );
    assert.ok(result.success);
    assert.strictEqual(result.value.length, MAX_REPAIR_OUTPUT_CHARS);
  });

  for (const closing of ["closes", "throws while closing"]) {
    test(`stops reading above the length limit, without a retry, when the stream ${closing}`, async () => {
      let calls = 0;
      let chunks = 0;
      let closed = 0;
      const port = createMockReviewerPort(async function* () {
        calls++;
        try {
          for (;;) {
            chunks++;
            yield { success: true, value: "x".repeat(10_000) };
          }
        } finally {
          closed++;
          // eslint-disable-next-line no-unsafe-finally
          if (closing !== "closes") throw new Error("aborted");
        }
      });
      const result = await new ExecuteManifestRepairUseCase(port).execute(
        "x",
        report,
      );
      assert.ok(!result.success);
      assert.match(
        String(result.error),
        /output is too long \(exceeds 100,000 characters\)/,
      );
      assert.deepStrictEqual(
        { calls, chunks, closed },
        { calls: 1, chunks: 11, closed: 1 },
      );
    });
  }
});
