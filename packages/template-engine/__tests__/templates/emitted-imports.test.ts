import { describe, it, beforeAll, afterAll, vi } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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

// "Cannot find module" and the "has no such member" family.
const UNRESOLVED_MODULE = 2307;
const NO_OVERLAP = 2367;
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

async function emit(
  templateIds: string[],
  overrideAnswers: Record<string, Record<string, QuestionAnswer>> = {},
  engine: QuestionEnginePort = defaultsQuestionEngine,
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-imports-"));
  const useCase = new AddTemplateUseCase(
    new FileSystemTemplateRegistry(TEMPLATES_DIR),
    engine,
    new FileSystemFileEmitter(TEMPLATES_DIR),
    new FileSystemTemplateConfigStore(),
  );
  await useCase.execute({
    templateIds,
    projectRoot: root,
    overrideAnswers,
  });
  return root;
}

// Every project checks against the same library and Node typings: parse once.
const sharedSources = new Map<string, ts.SourceFile | undefined>();
function cachingHost(options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, language, ...rest) => {
    if (!fileName.includes("node_modules")) {
      return read(fileName, language, ...rest);
    }
    if (!sharedSources.has(fileName)) {
      sharedSources.set(fileName, read(fileName, language, ...rest));
    }
    return sharedSources.get(fileName);
  };
  return host;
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
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    typeRoots: [TYPE_ROOT],
    types: ["node"],
    noUncheckedSideEffectImports: true,
  };
  const program = ts.createProgram(files, options, cachingHost(options));
  return ts.getPreEmitDiagnostics(program).flatMap((d) => {
    const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
    if (d.code === UNRESOLVED_MODULE) {
      const specifier = /Cannot find module '([^']+)'/.exec(message)?.[1] ?? "";
      if (!specifier.startsWith(".")) return [];
      // A stylesheet the project did get has no types; a missing one fails.
      const from = d.file?.fileName ?? root;
      if (
        specifier.endsWith(".css") &&
        existsSync(path.resolve(path.dirname(from), specifier))
      ) {
        return [];
      }
    } else if (d.code !== NO_OVERLAP && !MISSING_MEMBER.has(d.code)) {
      return [];
    }
    // A class whose base comes from an absent package has no inherited members.
    if (d.file?.text.slice(0, d.start).endsWith("this.")) return [];
    const file = d.file ? path.relative(root, d.file.fileName) : "";
    return [`${file}: TS${d.code} ${message}`];
  });
}

describe("emitted LLM adapter and agent graph", () => {
  let simple: string;
  let research: string;

  beforeAll(async () => {
    const ids = ["llm-adapter", "llm-adapter-bedrock", "langgraph"];
    simple = await emit(ids, {
      "llm-adapter": { primary_provider: "openai" },
    });
    research = await emit(ids, { langgraph: { graph_type: "research-agent" } });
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

const everyBooleanOn: QuestionEnginePort = {
  ask: async (q: TemplateQuestion): Promise<QuestionAnswer> =>
    q.type === "boolean" ? true : defaultsQuestionEngine.ask(q),
};

const templateIds = (await fs.readdir(TEMPLATES_DIR)).filter(
  (id) => !id.startsWith("_"),
);

// Every other option of every select question, one at a time.
const optionVariants: [string, Record<string, QuestionAnswer>][] =
  templateIds.flatMap((id) => {
    const manifest = JSON.parse(
      readFileSync(path.join(TEMPLATES_DIR, id, "manifest.json"), "utf-8"),
    ) as { questions?: TemplateQuestion[] };
    return (manifest.questions ?? []).flatMap((q) =>
      q.type === "select"
        ? q.options
            .filter((option) => option !== q.default)
            .map((option): [string, Record<string, QuestionAnswer>] => [
              id,
              { [q.id]: option },
            ])
        : [],
    );
  });

// Answers that only matter together.
const COMBINED_VARIANTS: [string, Record<string, QuestionAnswer>][] = [
  "memory",
  "supabase",
  "redis",
  "postgres",
].flatMap((checkpointing) =>
  ["simple-chain", "research-agent"].map(
    (graph_type): [string, Record<string, QuestionAnswer>] => [
      "langgraph",
      { checkpointing, graph_type, human_in_loop: true },
    ],
  ),
);

async function brokenIn(
  id: string,
  answers: Record<string, QuestionAnswer>,
  engine?: QuestionEnginePort,
): Promise<string[]> {
  const root = await emit([id], { [id]: answers }, engine);
  try {
    return await brokenImports(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe("every template resolves its own files", () => {
  it.each(templateIds)(
    "%s, default answers",
    async (id) => {
      assert.deepEqual(await brokenIn(id, {}), []);
    },
    60_000,
  );

  it.each(templateIds)(
    "%s, every boolean on",
    async (id) => {
      assert.deepEqual(await brokenIn(id, {}, everyBooleanOn), []);
    },
    60_000,
  );

  it.each([...optionVariants, ...COMBINED_VARIANTS])(
    "%s with %o",
    async (id, answers) => {
      assert.deepEqual(await brokenIn(id, answers), []);
    },
    60_000,
  );
});
