import { describe, it, beforeAll, afterAll, afterEach, vi } from "vitest";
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

interface Store {
  getCheckpointer(): Promise<unknown>;
  resetCheckpointerCache(): void;
}

// The drivers are not dependencies here, so both backends are stubs.
describe("langgraph checkpointer index", () => {
  let root: string;
  let store: Store;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-store-"));
    await new AddTemplateUseCase(
      new FileSystemTemplateRegistry(TEMPLATES_DIR),
      defaultsQuestionEngine,
      new FileSystemFileEmitter(TEMPLATES_DIR),
      new FileSystemTemplateConfigStore(),
    ).execute({
      templateIds: ["langgraph"],
      projectRoot: root,
      overrideAnswers: { langgraph: { checkpointing: "redis" } },
    });

    const dir = path.join(root, "src/infrastructure/langgraph/checkpointers");
    for (const name of ["memory", "redis"]) {
      vi.doMock(path.join(dir, `${name}-checkpointer.ts`), () => ({
        createCheckpointer: () => name,
      }));
    }
    store = await import(path.join(dir, "index.ts"));
  });

  afterEach(() => {
    delete process.env.LANGGRAPH_CHECKPOINTER;
    store.resetCheckpointerCache();
  });

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("uses memory when nothing is set", async () => {
    assert.equal(await store.getCheckpointer(), "memory");
  });

  it("uses the installed backend when it is selected", async () => {
    process.env.LANGGRAPH_CHECKPOINTER = "redis";
    assert.equal(await store.getCheckpointer(), "redis");
  });

  it("refuses a backend that is not installed and names the one that is", async () => {
    process.env.LANGGRAPH_CHECKPOINTER = "postgres";
    await assert.rejects(store.getCheckpointer(), /generated with "redis"/);
  });
});
