import { describe, it, beforeAll, beforeEach, afterAll, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { AddTemplateUseCase } from "../../src/application/use-cases/add-template.use-case.js";
import { FileSystemFileEmitter } from "../../src/infrastructure/file-emitter.adapter.js";
import { FileSystemTemplateConfigStore } from "../../src/infrastructure/template-config-store.adapter.js";
import { FileSystemTemplateRegistry } from "../../src/infrastructure/template-registry.adapter.js";
import type {
  TemplateQuestion,
  QuestionAnswer,
} from "../../src/domain/index.js";
import type { QuestionEnginePort } from "../../src/application/ports/question-engine.port.js";

const TEMPLATES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "templates",
);

const defaultsQuestionEngine: QuestionEnginePort = {
  ask: async (q: TemplateQuestion): Promise<QuestionAnswer> => {
    if (q.type === "boolean") return q.default ?? false;
    if (q.type === "multiselect") return q.default ?? [];
    if (q.type === "select") return q.default ?? q.options[0] ?? "";
    if (q.type === "text") return q.default ?? "";
    throw new Error(`auto question ${q.id} is resolved by the use case`);
  },
};

// The graph and the store are stubs: the library is not a dependency here.
const calls: string[] = [];
const graph = {
  getState: vi.fn(),
  updateState: vi.fn(),
  invoke: vi.fn(),
};

const pausedConfig = {
  configurable: { thread_id: "t1", checkpoint_id: "paused" },
};
const updatedConfig = {
  configurable: { thread_id: "t1", checkpoint_id: "updated" },
};

interface Adapter {
  resume(
    threadId: string,
    humanInput: string,
  ): Promise<{ ok: boolean; error?: { kind: string } }>;
}

describe("langgraph adapter — resume continues the paused run", () => {
  let root: string;
  let adapter: Adapter;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-resume-"));
    await new AddTemplateUseCase(
      new FileSystemTemplateRegistry(TEMPLATES_DIR),
      defaultsQuestionEngine,
      new FileSystemFileEmitter(TEMPLATES_DIR),
      new FileSystemTemplateConfigStore(),
    ).execute({
      templateIds: ["langgraph"],
      projectRoot: root,
      overrideAnswers: { langgraph: { human_in_loop: true } },
    });

    const emitted = path.join(root, "src/infrastructure/langgraph");
    vi.doMock(path.join(emitted, "graphs/simple-chain.graph.ts"), () => ({
      buildMainGraph: async () => graph,
    }));
    vi.doMock(path.join(emitted, "checkpointers/index.ts"), () => ({
      getCheckpointer: async () => ({}),
    }));
    ({ langGraphAdapter: adapter } = await import(
      path.join(emitted, "adapters/langgraph.adapter.ts")
    ));
  });

  beforeEach(() => {
    calls.length = 0;
    graph.getState.mockReset();
    graph.updateState.mockReset().mockImplementation(async () => {
      calls.push("updateState");
      return updatedConfig;
    });
    graph.invoke.mockReset().mockImplementation(async () => {
      calls.push("invoke");
      return { output: "done", steps: ["human-review:resumed"] };
    });
  });

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("writes only humanInput, then invokes with null on the new checkpoint", async () => {
    graph.getState.mockResolvedValue({
      next: ["human-review"],
      config: pausedConfig,
    });

    const result = await adapter.resume("t1", "approved");

    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["updateState", "invoke"]);
    assert.deepEqual(graph.getState.mock.calls[0], [
      { configurable: { thread_id: "t1" } },
    ]);
    assert.deepEqual(graph.updateState.mock.calls[0], [
      pausedConfig,
      { humanInput: "approved" },
    ]);
    assert.deepEqual(graph.invoke.mock.calls[0], [
      null,
      { ...updatedConfig, recursionLimit: 25 },
    ]);
  });

  for (const [thread, next] of [
    ["paused somewhere else", ["llm-call"]],
    ["unknown or already finished", []],
  ] as const) {
    it(`refuses a thread that is ${thread}`, async () => {
      graph.getState.mockResolvedValue({ next, config: pausedConfig });

      const result = await adapter.resume("t1", "approved");

      assert.equal(result.ok, false);
      assert.equal(result.error?.kind, "invalid-input");
      assert.deepEqual(calls, []);
    });
  }
});
