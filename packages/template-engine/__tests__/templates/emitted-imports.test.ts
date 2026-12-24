import { describe, it, beforeAll, afterAll, vi } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { AddTemplateUseCase } from "../../src/application/use-cases/add-template.use-case.js";
import { FileSystemFileEmitter } from "../../src/infrastructure/file-emitter.adapter.js";
import { FileSystemTemplateConfigStore } from "../../src/infrastructure/template-config-store.adapter.js";
import { FileSystemTemplateRegistry } from "../../src/infrastructure/template-registry.adapter.js";
import type {
  TemplateQuestion,
  QuestionAnswer,
} from "../../src/domain/index.js";
import type { QuestionEnginePort } from "../../src/application/ports/question-engine.port.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.resolve(HERE, "..", "..", "templates");
const TYPE_ROOT = path.dirname(
  path.dirname(fileURLToPath(import.meta.resolve("@types/node/package.json"))),
);

// Files emitted only for some answers, imported unconditionally today.
// The change that makes the default project build empties this list.
const GATED_IMPORTS = new Set([
  "./supabase-checkpointer",
  "./postgres-checkpointer",
  "./redis-checkpointer",
  "../nodes/human-review.node",
]);

// "Cannot find module" and the "has no such member" family.
const UNRESOLVED_MODULE = 2307;
const MISSING_MEMBER = new Set([2305, 2339, 2459, 2614, 2724]);

const defaultsQuestionEngine: QuestionEnginePort = {
  ask: async (q: TemplateQuestion): Promise<QuestionAnswer> => {
    if (q.type === "boolean") return q.default ?? false;
    if (q.type === "multiselect") return q.default ?? [];
    if (q.type === "select") return q.default ?? q.options[0] ?? "";
    if (q.type === "text") return q.default ?? "";
    throw new Error(`auto question ${q.id} is resolved by the use case`);
  },
};

async function emit(graphType: string, provider: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-imports-"));
  const useCase = new AddTemplateUseCase(
    new FileSystemTemplateRegistry(TEMPLATES_DIR),
    defaultsQuestionEngine,
    new FileSystemFileEmitter(TEMPLATES_DIR),
    new FileSystemTemplateConfigStore(),
  );
  await useCase.execute({
    templateIds: ["llm-adapter", "llm-adapter-bedrock", "langgraph"],
    projectRoot: root,
    overrideAnswers: {
      "llm-adapter": { primary_provider: provider },
      langgraph: { graph_type: graphType },
    },
  });
  return root;
}

// Packages the project would install itself are absent here, so an unresolved
// bare name is ignored; everything between the emitted files must resolve.
async function brokenImports(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .filter((e) => e.isFile() && /\.tsx?$/.test(e.name))
    .map((e) => path.join(e.parentPath, e.name));
  const program = ts.createProgram(files, {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    typeRoots: [TYPE_ROOT],
    types: ["node"],
  });
  return ts.getPreEmitDiagnostics(program).flatMap((d) => {
    const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    if (d.code === UNRESOLVED_MODULE) {
      const specifier = /Cannot find module '([^']+)'/.exec(message)?.[1] ?? "";
      if (!specifier.startsWith(".") || GATED_IMPORTS.has(specifier)) return [];
    } else if (!MISSING_MEMBER.has(d.code)) {
      return [];
    }
    const file = d.file ? path.relative(root, d.file.fileName) : "";
    return [`${file}: TS${d.code} ${message}`];
  });
}

describe("emitted LLM adapter and agent graph", () => {
  let simple: string;
  let research: string;

  beforeAll(async () => {
    simple = await emit("simple-chain", "openai");
    research = await emit("research-agent", "xai");
  });

  afterAll(async () => {
    for (const root of [simple, research]) {
      if (root) await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves every relative import of the simple-chain project", async () => {
    assert.deepEqual(await brokenImports(simple), []);
  }, 60_000);

  it("resolves every relative import of the research-agent project", async () => {
    assert.deepEqual(await brokenImports(research), []);
  }, 60_000);

  it("routes the shared client to the chosen primary provider", async () => {
    const client = await fs.readFile(
      path.join(simple, "src/infrastructure/llm/client.ts"),
      "utf-8",
    );
    assert.ok(client.includes('new LLMRouter("openai")'));
  });

  it("returns the model text on success and errorMessage on failure", async () => {
    const call = vi.fn();
    vi.doMock(path.join(research, "src/infrastructure/llm/index.ts"), () => ({
      llmClient: { call },
    }));
    const { synthesiserNode } = await import(
      path.join(
        research,
        "src/infrastructure/langgraph/nodes/synthesiser.node.ts",
      )
    );
    const state = {
      input: "question",
      messages: [{ content: "<answers>\nQ: a\nA: b\n</answers>" }],
    };

    call.mockResolvedValueOnce({ success: true, value: { content: "final" } });
    assert.equal((await synthesiserNode(state)).output, "final");

    call.mockResolvedValueOnce({
      success: false,
      error: { kind: "service", message: "down" },
    });
    assert.equal(
      (await synthesiserNode(state)).errorMessage,
      "synthesiser failed: down",
    );
  });
});
