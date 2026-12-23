/**
 * The manifest pipeline proposes: it records one transaction per new
 * context and writes nothing. Real manifest adapters over a temporary
 * workspace; no network.
 */
import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { EventBusPort } from "@hexagen/messaging";
import { InMemoryTransactionManager } from "@hexagen/transaction-system";
import type { Result } from "@hexagen/shared";
import { GenerateManifestPipelineToolUseCase } from "../../src/application/use-cases/generate-manifest-pipeline-tool.use-case.js";
import { AcceptTransactionToolUseCase } from "../../src/application/use-cases/accept-transaction-tool.use-case.js";
import {
  MANIFEST_WRITE_PATH,
  type Grant,
} from "../../src/application/kernel/grant.js";
import type { PipelineGenerationResponse } from "../../src/application/ports/out/manifest-generation-orchestration.port.js";
import type { ManifestGenerationOrchestrationPort } from "../../src/application/ports/out/manifest-generation-orchestration.port.js";
import type { GrantSignaturePort } from "../../src/application/ports/out/grant-signature.port.js";
import type { ScaffoldingPort } from "../../src/application/ports/out/scaffolding.port.js";
import type { TraceWritePort } from "../../src/application/ports/out/trace-write.port.js";
import { ManifestWriteAdapter } from "../../src/infrastructure/adapters/manifest-write.adapter.js";
import { ManifestContextReadAdapter } from "../../src/infrastructure/adapters/manifest-context-read.adapter.js";

const MANIFEST = `system: shop
scope: test
architecture: modular-monolith
bounded_contexts:
  - name: orders
    type: core
apps: []
`;

function pipelineResponse(
  overrides: Partial<PipelineGenerationResponse> = {},
): PipelineGenerationResponse {
  return {
    dryRun: false,
    yaml: "system: shop\n",
    contextCount: 2,
    totalPorts: 0,
    totalAdapters: 0,
    diagnostics: [],
    contexts: [
      { name: "billing", type: "core" },
      { name: "catalog", type: "supporting" },
    ],
    ...overrides,
  };
}

function portReturning(
  response: PipelineGenerationResponse,
): ManifestGenerationOrchestrationPort {
  return {
    generateTopology: async () => {
      throw new Error("unused");
    },
    generateAdapters: async () => {
      throw new Error("unused");
    },
    generateManifestPipeline: async () => response,
  };
}

const NOW = new Date("2026-09-30T12:00:00.000Z");

function grantFor(context: string): Grant {
  return {
    id: "grant-001",
    principal: "martin",
    agent: "agent-1",
    contexts: [context],
    paths: [MANIFEST_WRITE_PATH],
    tools: ["hexagen_create_context"],
    mode: "write",
    expires_at: "2026-09-30T18:00:00.000Z",
    signature: "test-signature",
  };
}

const trustedSignature: GrantSignaturePort = {
  verify: async (): Promise<Result<boolean, Error>> => ({
    success: true,
    value: true,
  }),
};
const traceStub: TraceWritePort = {
  appendGrantMissing: async () => ({ success: true, value: undefined }),
  appendLine: async () => ({ success: true, value: undefined }),
};
const scaffoldingStub = {} as ScaffoldingPort;
const eventBusStub: EventBusPort = {
  subscribe: () => () => {},
  publish: () => {},
  unsubscribe: () => {},
  clear: () => {},
} as unknown as EventBusPort;

describe("hexagen_generate_manifest_pipeline proposes transactions", () => {
  let root: string;
  let manifestPath: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "pipeline-proposes-"));
    await fs.mkdir(path.join(root, ".architecture"), { recursive: true });
    manifestPath = path.join(root, ".architecture", "manifest.yaml");
    await fs.writeFile(manifestPath, MANIFEST, "utf-8");
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  function build(response: PipelineGenerationResponse) {
    const tm = new InMemoryTransactionManager();
    const uc = new GenerateManifestPipelineToolUseCase(
      portReturning(response),
      tm,
      new ManifestContextReadAdapter(root),
    );
    const accept = new AcceptTransactionToolUseCase(
      tm,
      new ManifestWriteAdapter(root),
      scaffoldingStub,
      eventBusStub,
      traceStub,
      trustedSignature,
      () => NOW,
    );
    return { tm, uc, accept };
  }

  it("a run changes no byte of the manifest", async () => {
    const { uc, tm } = build(pipelineResponse());
    const before = await fs.readFile(manifestPath);

    const result = await uc.execute({ description: "a shop" });

    assert.deepEqual(await fs.readFile(manifestPath), before);
    assert.match(
      result.message,
      /Nothing is written until you accept each transaction with a Grant/,
    );
    assert.equal(result.transactions.length, 2);
    assert.deepEqual(
      result.transactions.map((t) => t.context),
      ["billing", "catalog"],
    );
    assert.equal(tm.list("pending").length, 2);
    for (const t of result.transactions) {
      assert.ok(tm.get(t.id));
    }
  });

  it("accepting a returned transaction with a grant adds the context", async () => {
    const { uc, accept } = build(pipelineResponse());
    const result = await uc.execute({ description: "a shop" });
    const billing = result.transactions.find((t) => t.context === "billing");

    const accepted = await accept.execute({
      transaction_id: billing?.id ?? "",
      grant: grantFor("billing"),
    });

    assert.equal(accepted.success, true);
    const written = await fs.readFile(manifestPath, "utf-8");
    assert.match(written, /name: billing/);
    assert.doesNotMatch(written, /name: catalog/);
  });

  it("accepting without a grant is refused", async () => {
    const { uc, accept } = build(pipelineResponse());
    const before = await fs.readFile(manifestPath);
    const result = await uc.execute({ description: "a shop" });

    const accepted = await accept.execute({
      transaction_id: result.transactions[0]?.id ?? "",
    });

    assert.equal(accepted.success, false);
    assert.match(String(accepted.error), /No Grant supplied/);
    assert.deepEqual(await fs.readFile(manifestPath), before);
  });

  it("with diagnostics nothing is proposed", async () => {
    const { uc, tm } = build(
      pipelineResponse({
        diagnostics: [{ code: "depends-on-unknown-context", message: "x" }],
      }),
    );

    const result = await uc.execute({ description: "a shop" });

    assert.deepEqual(result.transactions, []);
    assert.equal(tm.list().length, 0);
    assert.equal(result.diagnostics.length, 1);
  });

  it("a dry run proposes nothing", async () => {
    const { uc, tm } = build(pipelineResponse({ dryRun: true }));

    const result = await uc.execute({ description: "a shop", dryRun: true });

    assert.deepEqual(result.transactions, []);
    assert.equal(tm.list().length, 0);
  });

  it("reports a context that exists already or has an invalid name, and does not propose it", async () => {
    const { uc, tm } = build(
      pipelineResponse({
        contexts: [
          { name: "orders", type: "core" },
          { name: "Bad Name", type: "core" },
          { name: "billing", type: "core" },
        ],
      }),
    );

    const result = await uc.execute({ description: "a shop" });

    assert.deepEqual(
      result.transactions.map((t) => t.context),
      ["billing"],
    );
    assert.deepEqual(
      result.notProposed.map((n) => n.context),
      ["orders", "Bad Name"],
    );
    assert.equal(tm.list("pending").length, 1);
  });

  it("rejects the proposals made in this call when one proposal fails", async () => {
    const tm = new InMemoryTransactionManager();
    let calls = 0;
    const realBegin = tm.begin.bind(tm);
    tm.begin = ((...args: Parameters<typeof tm.begin>) => {
      calls += 1;
      if (calls === 2) throw new Error("store unavailable");
      return realBegin(...args);
    }) as typeof tm.begin;
    const uc = new GenerateManifestPipelineToolUseCase(
      portReturning(pipelineResponse()),
      tm,
      new ManifestContextReadAdapter(root),
    );

    await assert.rejects(() => uc.execute({ description: "a shop" }), {
      message: /store unavailable/,
    });

    assert.equal(tm.list("pending").length, 0);
    assert.equal(tm.list("rolled_back").length, 1);
  });

  it("throws if description is empty", async () => {
    const { uc } = build(pipelineResponse());
    await assert.rejects(() => uc.execute({ description: "  " }), {
      message: "description is required",
    });
  });
});
