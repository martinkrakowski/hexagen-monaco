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
  ): Promise<{ ok: boolean; error?: { kind: string; message: string } }>;
}

const paused = { next: ["human-review"], config: pausedConfig };

/** A run of the graph that ends when the test says so. */
function held() {
  let end!: (error?: Error) => void;
  const run = new Promise<{ output: string }>((resolve, reject) => {
    end = (error) => (error ? reject(error) : resolve({ output: "done" }));
  });
  return { run, end };
}

function emit(root: string, answers: Record<string, string | boolean>) {
  return new AddTemplateUseCase(
    new FileSystemTemplateRegistry(TEMPLATES_DIR),
    defaultsQuestionEngine,
    new FileSystemFileEmitter(TEMPLATES_DIR),
    new FileSystemTemplateConfigStore(),
  ).execute({
    templateIds: ["langgraph"],
    projectRoot: root,
    overrideAnswers: { langgraph: answers },
  });
}

describe("langgraph adapter — resume continues the paused run", () => {
  let root: string;
  let adapter: Adapter;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-resume-"));
    await emit(root, { human_in_loop: true });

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

  const times = (name: string) => calls.filter((call) => call === name).length;

  it("lets one of two resumes started together run, and refuses the other", async () => {
    graph.getState.mockResolvedValue(paused);

    const [first, second] = await Promise.all([
      adapter.resume("t1", "approved"),
      adapter.resume("t1", "approved"),
    ]);

    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    assert.equal(second.error?.kind, "invalid-input");
    assert.match(second.error!.message, /already being resumed/);
    assert.equal(times("updateState"), 1);
    assert.equal(times("invoke"), 1);
  });

  for (const [how, error] of [
    ["ends", undefined],
    ["throws", new Error("boom")],
  ] as const) {
    it(`reads the graph's state again for a resume after the first ${how}`, async () => {
      graph.getState.mockResolvedValue(paused);
      const slow = held();
      graph.invoke.mockReturnValueOnce(slow.run);

      const first = adapter.resume("t1", "approved");
      const meanwhile = await adapter.resume("t1", "approved");
      slow.end(error);
      assert.equal((await first).ok, error === undefined);
      graph.getState.mockResolvedValue({ next: [], config: pausedConfig });
      const after = await adapter.resume("t1", "approved");

      assert.match(meanwhile.error!.message, /already being resumed/);
      assert.match(after.error!.message, /is not paused/);
      assert.equal(graph.getState.mock.calls.length, 2);
    });
  }

  it("resumes two different threads together", async () => {
    graph.getState.mockResolvedValue(paused);
    const slow = held();
    graph.invoke.mockReturnValue(slow.run);

    const both = Promise.all([
      adapter.resume("t1", "approved"),
      adapter.resume("t2", "approved"),
    ]);
    await vi.waitFor(() => assert.equal(graph.invoke.mock.calls.length, 2));
    slow.end();

    assert.deepEqual(
      (await both).map((result) => result.ok),
      [true, true],
    );
  });

  it("still refuses a second resume from a re-evaluated module", async () => {
    graph.getState.mockResolvedValue(paused);
    const slow = held();
    graph.invoke.mockReturnValueOnce(slow.run);
    const first = adapter.resume("t1", "approved");

    vi.resetModules();
    const reloaded: { langGraphAdapter: Adapter } = await import(
      path.join(
        root,
        "src/infrastructure/langgraph/adapters/langgraph.adapter.ts",
      )
    );
    assert.notEqual(reloaded.langGraphAdapter, adapter);
    const second = await reloaded.langGraphAdapter.resume("t1", "approved");
    slow.end();
    await first;

    assert.match(second.error!.message, /already being resumed/);
  });
});

describe("langgraph graphs — building with human review switched on", () => {
  const roots: string[] = [];
  const before = process.env.LANGGRAPH_HITL_ENABLED;

  beforeAll(() => {
    class StateGraph {
      addNode = () => this;
      addEdge = () => this;
      addConditionalEdges = () => this;
      compile = (options: unknown) => options;
    }
    const Annotation = Object.assign((spec: unknown) => spec, {
      Root: (spec: unknown) => spec,
    });
    vi.doMock("@langchain/langgraph", () => ({
      StateGraph,
      Annotation,
      START: "__start__",
      END: "__end__",
    }));
    vi.doMock("@langchain/core/messages", () => ({
      AIMessage: class {},
      HumanMessage: class {},
    }));
  });

  afterAll(async () => {
    if (before === undefined) delete process.env.LANGGRAPH_HITL_ENABLED;
    else process.env.LANGGRAPH_HITL_ENABLED = before;
    vi.doUnmock("@langchain/langgraph");
    vi.doUnmock("@langchain/core/messages");
    for (const root of roots) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function build(graphType: string, humanInLoop: boolean) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-guard-"));
    roots.push(root);
    await emit(root, { graph_type: graphType, human_in_loop: humanInLoop });
    const { buildMainGraph } = await import(
      path.join(
        root,
        `src/infrastructure/langgraph/graphs/${graphType}.graph.ts`,
      )
    );
    process.env.LANGGRAPH_HITL_ENABLED = "true";
    return buildMainGraph({}) as Promise<{ interruptBefore?: string[] }>;
  }

  for (const graphType of ["simple-chain", "research-agent"]) {
    it(`${graphType}: throws for a project generated without human_in_loop`, async () => {
      await assert.rejects(build(graphType, false), /has no resume route/);
    });

    it(`${graphType}: compiles the pause for a project generated with it`, async () => {
      const compiled = await build(graphType, true);
      assert.deepEqual(compiled.interruptBefore, ["human-review"]);
    });
  }
});
