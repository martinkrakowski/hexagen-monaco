/**
 * End-to-end tests for the `hexagen_remove_adapter` and
 * `hexagen_remove_dependency` MCP tools (HXA1c): dry-run, live
 * pending-approval, accept-transaction application, missing-target refusal,
 * hostile-input refusal, and registry uniqueness.
 *
 * Tool handlers are driven through `toolRegistry.get(name)!.handler` with a
 * real use case wired to an `InMemoryTransactionManager`, so a handler that
 * dropped or swapped fields fails these tests rather than the use case's own
 * (already covered) validation.
 */
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";
import type { EventBusPort } from "@hexagen/messaging";
import type { Result } from "@hexagen/shared";
import { InMemoryTransactionManager } from "@hexagen/transaction-system";
import type { TransactionManagerPort } from "@hexagen/transaction-system";
import type {
  MCPServerAdapterDependencies,
  ManifestRemovalToolDependencies,
} from "../../src/infrastructure/adapters/mcp-server.types.js";
import {
  allTools,
  toolRegistry,
} from "../../src/infrastructure/adapters/tools/registry.js";
import { RemoveAdapterToolUseCase } from "../../src/application/use-cases/remove-adapter-tool.use-case.js";
import { RemoveDependencyToolUseCase } from "../../src/application/use-cases/remove-dependency-tool.use-case.js";
import { RemovePortToolUseCase } from "../../src/application/use-cases/remove-port-tool.use-case.js";
import { ManifestWriteAdapter } from "../../src/infrastructure/adapters/manifest-write.adapter.js";
import { AcceptTransactionToolUseCase } from "../../src/application/use-cases/accept-transaction-tool.use-case.js";
import { CreateContextToolUseCase } from "../../src/application/use-cases/create-context-tool.use-case.js";
import { RemoveContextToolUseCase } from "../../src/application/use-cases/remove-context-tool.use-case.js";
import { PENDING_MANIFEST_MUTATION_KEY } from "../../src/application/pending-manifest-mutation.js";
import {
  MANIFEST_WRITE_PATH,
  type Grant,
} from "../../src/application/kernel/grant.js";
import type { ManifestWritePort } from "../../src/application/ports/out/manifest-write.port.js";
import type { ScaffoldingPort } from "../../src/application/ports/out/scaffolding.port.js";
import type {
  GrantMissingAppendInput,
  TraceAppendInput,
  TraceWritePort,
} from "../../src/application/ports/out/trace-write.port.js";
import type { GrantSignaturePort } from "../../src/application/ports/out/grant-signature.port.js";
import type { TraceRecord } from "../../src/application/kernel/trace.js";

const REMOVE_ADAPTER = "hexagen_remove_adapter";
const REMOVE_DEPENDENCY = "hexagen_remove_dependency";
const POLLUTING_KEY = "__" + "proto__"; // built at runtime, never a literal key

class ManifestWriteSpy implements ManifestWritePort {
  writes: string[] = [];
  removeAdapterCalls: Array<{
    contextName: string;
    adapterName: string;
    portName: string;
  }> = [];
  removeDependencyCalls: Array<{ sourceModule: string; targetModule: string }> =
    [];
  validateRemovePortCalls: Array<{
    contextName: string;
    portName: string;
    direction: string;
  }> = [];
  validateRemoveAdapterCalls: Array<{
    contextName: string;
    adapterName: string;
    portName: string;
  }> = [];
  validateRemoveDependencyCalls: Array<{
    sourceModule: string;
    targetModule: string;
  }> = [];
  validateRemovePortResult: Result<{
    valid: boolean;
    wouldRemove: boolean;
    errors: string[];
  }> = { success: true, value: { valid: true, wouldRemove: true, errors: [] } };
  validateRemoveAdapterResult: Result<{ valid: boolean; errors: string[] }> = {
    success: true,
    value: { valid: true, errors: [] },
  };
  validateRemoveDependencyResult: Result<{
    valid: boolean;
    errors: string[];
  }> = { success: true, value: { valid: true, errors: [] } };
  removeAdapterResult: Result<{ removed: boolean }, Error> = {
    success: true,
    value: { removed: true },
  };
  removeDependencyResult: Result<{ removed: boolean }, Error> = {
    success: true,
    value: { removed: true },
  };
  async validateDependency() {
    return { success: true as const, value: { valid: true, errors: [] } };
  }
  async validateRemovePort(command: {
    contextName: string;
    portName: string;
    direction: string;
  }) {
    // Read-only: recorded, but never pushed to `writes`.
    this.validateRemovePortCalls.push(command);
    return this.validateRemovePortResult;
  }
  async validateRemoveAdapter(command: {
    contextName: string;
    adapterName: string;
    portName: string;
  }) {
    this.validateRemoveAdapterCalls.push(command);
    return this.validateRemoveAdapterResult;
  }
  async validateRemoveDependency(command: {
    sourceModule: string;
    targetModule: string;
  }) {
    this.validateRemoveDependencyCalls.push(command);
    return this.validateRemoveDependencyResult;
  }
  async addDependency() {
    return { success: true as const, value: { updated: true } };
  }
  async registerBoundedContext() {
    this.writes.push("registerBoundedContext");
    return {
      success: true as const,
      value: { registered: true, alreadyExisted: false },
    };
  }
  async registerPort() {
    return { success: true as const, value: { registered: true } };
  }
  async registerAdapter() {
    return { success: true as const, value: { registered: true } };
  }
  async removePort() {
    return { success: true as const, value: { removed: true } };
  }
  async removeAdapter(command: {
    contextName: string;
    adapterName: string;
    portName: string;
  }) {
    this.writes.push("removeAdapter");
    this.removeAdapterCalls.push(command);
    return this.removeAdapterResult;
  }
  async removeDependency(command: {
    sourceModule: string;
    targetModule: string;
  }) {
    this.writes.push("removeDependency");
    this.removeDependencyCalls.push(command);
    return this.removeDependencyResult;
  }
  async removeContext() {
    return { success: true as const, value: { removed: true } };
  }
}

class ScaffoldingStub implements ScaffoldingPort {
  async scaffoldModule() {
    return { success: true as const, value: { filesCreated: [] } };
  }
  async createPort() {
    return { success: true as const, value: { fileCreated: "" } };
  }
  async createAdapter() {
    return { success: true as const, value: { fileCreated: "" } };
  }
  async deleteCreatedFiles(paths: string[]) {
    return { success: true as const, value: { deleted: paths } };
  }
}

class EventBusFake implements EventBusPort {
  published: Array<{ type: string; payload: unknown }> = [];
  subscribe(): () => void {
    return () => {};
  }
  publish(event: unknown): void {
    const e = event as { type: string; payload: unknown };
    this.published.push({ type: e.type, payload: e.payload });
  }
  unsubscribe(): void {}
  clear(): void {}
}

class TraceWriteSpy implements TraceWritePort {
  missing: GrantMissingAppendInput[] = [];
  lines: TraceRecord[] = [];
  async appendGrantMissing(
    input: GrantMissingAppendInput,
  ): Promise<Result<void, Error>> {
    this.missing.push(input);
    return { success: true, value: undefined };
  }
  async appendLine(input: TraceAppendInput): Promise<Result<void, Error>> {
    this.lines.push({
      grant_id: input.grant_id,
      goal_id: input.goal_id,
      tool_calls: [
        {
          name: input.tool_call.name,
          args_digest: "sha256:test",
          result_digest: "sha256:test",
          time: input.tool_call.time,
        },
      ],
      halt_reason: input.halt_reason,
      transaction_ids: [...input.transaction_ids],
      started_at: input.started_at,
      ended_at: input.ended_at,
    });
    return { success: true, value: undefined };
  }
}

class GrantSignatureSpy implements GrantSignaturePort {
  async verify(): Promise<Result<boolean, Error>> {
    return { success: true, value: true };
  }
}

const NOW = new Date("2026-09-30T12:00:00.000Z");

/**
 * TransactionManagerPort wrapper that counts `begin` calls while delegating
 * to a real in-memory manager, so tests assert how many transactions the
 * use case they actually receive begins.
 */
class CountingTransactionManager implements TransactionManagerPort {
  beginCalls = 0;
  private readonly inner = new InMemoryTransactionManager();

  begin(
    intentId: string,
    metadata?: Record<string, unknown>,
  ): ReturnType<InMemoryTransactionManager["begin"]> {
    this.beginCalls += 1;
    return this.inner.begin(intentId, metadata);
  }
  transition(
    ...args: Parameters<InMemoryTransactionManager["transition"]>
  ): ReturnType<InMemoryTransactionManager["transition"]> {
    return this.inner.transition(...args);
  }
  get(
    ...args: Parameters<InMemoryTransactionManager["get"]>
  ): ReturnType<InMemoryTransactionManager["get"]> {
    return this.inner.get(...args);
  }
  list(
    ...args: Parameters<InMemoryTransactionManager["list"]>
  ): ReturnType<InMemoryTransactionManager["list"]> {
    return this.inner.list(...args);
  }
  commit(
    ...args: Parameters<InMemoryTransactionManager["commit"]>
  ): ReturnType<InMemoryTransactionManager["commit"]> {
    return this.inner.commit(...args);
  }
  rollback(
    ...args: Parameters<InMemoryTransactionManager["rollback"]>
  ): ReturnType<InMemoryTransactionManager["rollback"]> {
    return this.inner.rollback(...args);
  }
  fail(
    ...args: Parameters<InMemoryTransactionManager["fail"]>
  ): ReturnType<InMemoryTransactionManager["fail"]> {
    return this.inner.fail(...args);
  }
  compareAndSetStatus(
    ...args: Parameters<InMemoryTransactionManager["compareAndSetStatus"]>
  ): ReturnType<InMemoryTransactionManager["compareAndSetStatus"]> {
    return this.inner.compareAndSetStatus(...args);
  }
}

function baseGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    id: "grant-001",
    principal: "martin",
    agent: "agent-1",
    contexts: ["alpha-context", "alpha_source"],
    paths: [MANIFEST_WRITE_PATH],
    tools: [REMOVE_ADAPTER, REMOVE_DEPENDENCY],
    mode: "write",
    expires_at: "2026-09-30T18:00:00.000Z",
    signature: "test-signature",
    ...overrides,
  };
}

/** Minimal deps bag for the two removal handlers, typed on the ports. */
function removalDeps(
  overrides: Partial<ManifestRemovalToolDependencies> = {},
): MCPServerAdapterDependencies {
  const tm = new InMemoryTransactionManager();
  const write = new ManifestWriteSpy();
  return {
    removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm, write),
    removeDependencyToolUseCase: new RemoveDependencyToolUseCase(tm, write),
    ...overrides,
  } as unknown as MCPServerAdapterDependencies;
}

function parseContent(result: {
  content: Array<{ text: string }>;
}): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("hexagen_remove_adapter / hexagen_remove_dependency registry", () => {
  it("registers each removal tool exactly once in allTools and toolRegistry", () => {
    const adapterEntries = allTools.filter((t) => t.name === REMOVE_ADAPTER);
    const dependencyEntries = allTools.filter(
      (t) => t.name === REMOVE_DEPENDENCY,
    );
    assert.equal(adapterEntries.length, 1);
    assert.equal(dependencyEntries.length, 1);
    assert.equal(toolRegistry.has(REMOVE_ADAPTER), true);
    assert.equal(toolRegistry.has(REMOVE_DEPENDENCY), true);
    // Map keys are unique by construction; the uniqueness claim is about
    // allTools, so re-derive the registry and confirm no silent overwrite:
    const names = allTools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });
});

describe("hexagen_remove_adapter dry-run", () => {
  it("returns dryRun=true removed=false and begins no transaction", async () => {
    const write = new ManifestWriteSpy();
    const tm = new CountingTransactionManager();
    const deps = removalDeps({
      removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm, write),
    });
    // Distinct field values so a handler that swaps fields fails.
    const result = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      {
        context_name: "alpha-context",
        adapter_name: "beta_adapter",
        port_name: "gamma_port",
        dry_run: true,
      },
      deps,
    );
    assert.equal(result.isError, undefined);
    const parsed = parseContent(result);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.removed, false);
    assert.equal(tm.beginCalls, 0);
    assert.equal(tm.list().length, 0);
    assert.equal(write.writes.length, 0);
    assert.equal(write.removeAdapterCalls.length, 0);
    assert.equal(write.validateRemoveAdapterCalls.length, 1);
    assert.deepEqual(write.validateRemoveAdapterCalls[0], {
      contextName: "alpha-context",
      adapterName: "beta_adapter",
      portName: "gamma_port",
    });
  });
});

describe("hexagen_remove_dependency dry-run", () => {
  it("returns dryRun=true removed=false and begins no transaction", async () => {
    const write = new ManifestWriteSpy();
    const tm = new CountingTransactionManager();
    const deps = removalDeps({
      removeDependencyToolUseCase: new RemoveDependencyToolUseCase(tm, write),
    });
    const result = await toolRegistry.get(REMOVE_DEPENDENCY)!.handler(
      {
        source_module: "alpha_source",
        target_module: "beta_target",
        dry_run: true,
      },
      deps,
    );
    assert.equal(result.isError, undefined);
    const parsed = parseContent(result);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.removed, false);
    assert.equal(tm.beginCalls, 0);
    assert.equal(tm.list().length, 0);
    assert.equal(write.writes.length, 0);
    assert.equal(write.removeDependencyCalls.length, 0);
    assert.equal(write.validateRemoveDependencyCalls.length, 1);
    assert.deepEqual(write.validateRemoveDependencyCalls[0], {
      sourceModule: "alpha_source",
      targetModule: "beta_target",
    });
  });
});

describe("hexagen_remove_adapter live proposal", () => {
  it("returns pendingApproval=true with a transactionId and begins one pending-mutation transaction", async () => {
    const tm = new CountingTransactionManager();
    const deps = removalDeps({
      removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm),
    });
    const result = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      {
        context_name: "alpha-context",
        adapter_name: "beta_adapter",
        port_name: "gamma_port",
        dry_run: false,
      },
      deps,
    );
    assert.equal(result.isError, undefined);
    const parsed = parseContent(result);
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.removed, false);
    assert.equal(parsed.pendingApproval, true);
    assert.ok(typeof parsed.transactionId === "string");
    assert.ok((parsed.transactionId as string).length > 0);
    assert.equal(tm.beginCalls, 1);
    const pending = tm.list();
    assert.equal(pending.length, 1);
    const metadata = pending[0]!.metadata;
    assert.ok(
      Object.prototype.hasOwnProperty.call(
        metadata,
        PENDING_MANIFEST_MUTATION_KEY,
      ),
    );
  });
});

describe("hexagen_remove_dependency live proposal", () => {
  it("returns pendingApproval=true with a transactionId and begins one pending-mutation transaction", async () => {
    const tm = new CountingTransactionManager();
    const deps = removalDeps({
      removeDependencyToolUseCase: new RemoveDependencyToolUseCase(tm),
    });
    const result = await toolRegistry.get(REMOVE_DEPENDENCY)!.handler(
      {
        source_module: "alpha_source",
        target_module: "beta_target",
        dry_run: false,
      },
      deps,
    );
    assert.equal(result.isError, undefined);
    const parsed = parseContent(result);
    assert.equal(parsed.dryRun, false);
    assert.equal(parsed.removed, false);
    assert.equal(parsed.pendingApproval, true);
    assert.ok(typeof parsed.transactionId === "string");
    assert.ok((parsed.transactionId as string).length > 0);
    assert.equal(tm.beginCalls, 1);
    const pending = tm.list();
    assert.equal(pending.length, 1);
    const metadata = pending[0]!.metadata;
    assert.ok(
      Object.prototype.hasOwnProperty.call(
        metadata,
        PENDING_MANIFEST_MUTATION_KEY,
      ),
    );
  });
});

describe("hexagen_remove_adapter accepted end-to-end", () => {
  it("applies exactly one removeAdapter with the proposed fields and publishes AdapterRemoved", async () => {
    const write = new ManifestWriteSpy();
    const events = new EventBusFake();
    const tm = new InMemoryTransactionManager();
    const deps = removalDeps({
      removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm),
    });
    const proposal = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      {
        context_name: "alpha-context",
        adapter_name: "beta_adapter",
        port_name: "gamma_port",
        dry_run: false,
      },
      deps,
    );
    const transactionId = parseContent(proposal).transactionId as string;
    const accept = new AcceptTransactionToolUseCase(
      tm,
      write,
      new ScaffoldingStub(),
      events,
      new TraceWriteSpy(),
      new GrantSignatureSpy(),
      () => NOW,
    );
    const result = await accept.execute({
      transaction_id: transactionId,
      grant: baseGrant({ tools: [REMOVE_ADAPTER] }),
    });
    assert.equal(result.success, true);
    assert.equal(write.removeAdapterCalls.length, 1);
    assert.deepEqual(write.removeAdapterCalls[0], {
      contextName: "alpha-context",
      adapterName: "beta_adapter",
      portName: "gamma_port",
    });
    const removed = events.published.filter((e) => e.type === "AdapterRemoved");
    assert.equal(removed.length, 1);
  });
});

describe("hexagen_remove_dependency accepted end-to-end", () => {
  it("applies exactly one removeDependency with the proposed fields and publishes DependencyRemoved", async () => {
    const write = new ManifestWriteSpy();
    const events = new EventBusFake();
    const tm = new InMemoryTransactionManager();
    const deps = removalDeps({
      removeDependencyToolUseCase: new RemoveDependencyToolUseCase(tm),
    });
    const proposal = await toolRegistry.get(REMOVE_DEPENDENCY)!.handler(
      {
        source_module: "alpha_source",
        target_module: "beta_target",
        dry_run: false,
      },
      deps,
    );
    const transactionId = parseContent(proposal).transactionId as string;
    const accept = new AcceptTransactionToolUseCase(
      tm,
      write,
      new ScaffoldingStub(),
      events,
      new TraceWriteSpy(),
      new GrantSignatureSpy(),
      () => NOW,
    );
    const result = await accept.execute({
      transaction_id: transactionId,
      grant: baseGrant({ tools: [REMOVE_DEPENDENCY] }),
    });
    assert.equal(result.success, true);
    assert.equal(write.removeDependencyCalls.length, 1);
    assert.deepEqual(write.removeDependencyCalls[0], {
      sourceModule: "alpha_source",
      targetModule: "beta_target",
    });
    const removed = events.published.filter(
      (e) => e.type === "DependencyRemoved",
    );
    assert.equal(removed.length, 1);
  });
});

describe("missing-target refusal at accept", () => {
  it("surfaces the write failure as success=false when removeAdapter reports the target missing", async () => {
    const write = new ManifestWriteSpy();
    write.removeAdapterResult = {
      success: false,
      error: new Error("adapter not found in manifest"),
    };
    const events = new EventBusFake();
    const tm = new InMemoryTransactionManager();
    const deps = removalDeps({
      removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm),
    });
    const proposal = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      {
        context_name: "alpha-context",
        adapter_name: "beta_adapter",
        port_name: "gamma_port",
        dry_run: false,
      },
      deps,
    );
    const transactionId = parseContent(proposal).transactionId as string;
    const accept = new AcceptTransactionToolUseCase(
      tm,
      write,
      new ScaffoldingStub(),
      events,
      new TraceWriteSpy(),
      new GrantSignatureSpy(),
      () => NOW,
    );
    const result = await accept.execute({
      transaction_id: transactionId,
      grant: baseGrant({ tools: [REMOVE_ADAPTER] }),
    });
    assert.equal(result.success, false);
    assert.match(String((result as { error?: Error }).error), /not found/);
    // One attempted call, but no removal ever reported.
    assert.equal(write.removeAdapterCalls.length, 1);
    assert.equal(
      events.published.filter((e) => e.type === "AdapterRemoved").length,
      0,
    );
  });
});

describe("grant enforcement on removal transactions", () => {
  it("denies accepting with no grant: success=false, zero writes, transaction stays uncommitted", async () => {
    const write = new ManifestWriteSpy();
    const tm = new InMemoryTransactionManager();
    const deps = removalDeps({
      removeAdapterToolUseCase: new RemoveAdapterToolUseCase(tm),
    });
    const proposal = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      {
        context_name: "alpha-context",
        adapter_name: "beta_adapter",
        port_name: "gamma_port",
        dry_run: false,
      },
      deps,
    );
    const transactionId = parseContent(proposal).transactionId as string;
    const accept = new AcceptTransactionToolUseCase(
      tm,
      write,
      new ScaffoldingStub(),
      new EventBusFake(),
      new TraceWriteSpy(),
      new GrantSignatureSpy(),
      () => NOW,
    );
    const result = await accept.execute({ transaction_id: transactionId });
    assert.equal(result.success, false);
    assert.equal(write.writes.length, 0);
    assert.equal(write.removeAdapterCalls.length, 0);
    assert.equal(tm.get(transactionId)!.status, "pending");
  });

  it("denies accepting with a grant that lacks the tool: success=false, zero writes, transaction stays uncommitted", async () => {
    const write = new ManifestWriteSpy();
    const tm = new InMemoryTransactionManager();
    const deps = removalDeps({
      removeDependencyToolUseCase: new RemoveDependencyToolUseCase(tm),
    });
    const proposal = await toolRegistry.get(REMOVE_DEPENDENCY)!.handler(
      {
        source_module: "alpha_source",
        target_module: "beta_target",
        dry_run: false,
      },
      deps,
    );
    const transactionId = parseContent(proposal).transactionId as string;
    const accept = new AcceptTransactionToolUseCase(
      tm,
      write,
      new ScaffoldingStub(),
      new EventBusFake(),
      new TraceWriteSpy(),
      new GrantSignatureSpy(),
      () => NOW,
    );
    const result = await accept.execute({
      transaction_id: transactionId,
      grant: baseGrant({ tools: ["hexagen_create_context"] }),
    });
    assert.equal(result.success, false);
    assert.match(
      String((result as { error?: Error }).error),
      /does not include tool/,
    );
    assert.equal(write.writes.length, 0);
    assert.equal(write.removeDependencyCalls.length, 0);
    assert.equal(tm.get(transactionId)!.status, "pending");
  });
});

describe("context removal accepts the kebab-case name create-context accepts", () => {
  it("accepts the same kebab-case context name for removal as create-context", async () => {
    const tm = new CountingTransactionManager();
    const create = new CreateContextToolUseCase(tm);
    const created = await create.execute({
      name: "local-llm",
      type: "core",
      dry_run: false,
    });
    assert.equal(created.pendingApproval, true);
    // The same name create-context accepted is accepted for removal.
    const remove = new RemoveContextToolUseCase(tm);
    const removed = await remove.execute({
      context_name: "local-llm",
      dry_run: false,
    });
    assert.equal(removed.pendingApproval, true);
    assert.ok(typeof removed.transactionId === "string");
    assert.equal(tm.beginCalls, 2);
  });

  it("refuses a kebab-case context name that create-context would refuse", async () => {
    const tm = new CountingTransactionManager();
    const remove = new RemoveContextToolUseCase(tm);
    await assert.rejects(
      async () => remove.execute({ context_name: "Local_LLM", dry_run: false }),
      /kebab-case/,
    );
    assert.equal(tm.beginCalls, 0);
  });
});

/**
 * Direct use-case boundary harness: instantiate the removal use cases with a
 * transaction manager spy and call `execute` directly, so the use-case guards
 * are the refusing layer under test.
 */
function refusalUseCase(tool: "adapter" | "dependency"): {
  tm: CountingTransactionManager;
  execute: (input: unknown) => Promise<unknown>;
} {
  const tm = new CountingTransactionManager();
  const useCase =
    tool === "adapter"
      ? new RemoveAdapterToolUseCase(tm)
      : new RemoveDependencyToolUseCase(tm);
  return {
    tm,
    execute: (input: unknown) => useCase.execute(input as never),
  };
}

describe("blank / missing required fields", () => {
  const blankCases: Array<[string, Record<string, unknown>]> = [
    [
      "empty context_name",
      { context_name: "", adapter_name: "a", port_name: "p" },
    ],
    [
      "whitespace context_name",
      { context_name: "   ", adapter_name: "a", port_name: "p" },
    ],
    [
      "empty adapter_name",
      { context_name: "c", adapter_name: "", port_name: "p" },
    ],
    [
      "empty port_name",
      { context_name: "c", adapter_name: "a", port_name: " " },
    ],
  ];

  for (const [title, args] of blankCases) {
    it(`RemoveAdapterToolUseCase refuses a ${title} and begins no transaction`, async () => {
      const { tm, execute } = refusalUseCase("adapter");
      await assert.rejects(() => execute(args), /are required/);
      assert.equal(tm.beginCalls, 0);
    });
  }

  const blankDependencyCases: Array<[string, Record<string, unknown>]> = [
    ["empty source_module", { source_module: "", target_module: "t" }],
    ["whitespace source_module", { source_module: "  ", target_module: "t" }],
    ["empty target_module", { source_module: "s", target_module: "" }],
  ];

  for (const [title, args] of blankDependencyCases) {
    it(`RemoveDependencyToolUseCase refuses a ${title} and begins no transaction`, async () => {
      const { tm, execute } = refusalUseCase("dependency");
      await assert.rejects(() => execute(args), /are required/);
      assert.equal(tm.beginCalls, 0);
    });
  }

  it("refuses an oversized string beyond the 4096 cap and begins no transaction", async () => {
    const { tm, execute } = refusalUseCase("adapter");
    await assert.rejects(
      () =>
        execute({
          context_name: "c".repeat(4097),
          adapter_name: "a",
          port_name: "p",
        }),
      /exceeds maximum length/,
    );
    assert.equal(tm.beginCalls, 0);
  });

  it("refuses a non-boolean dry_run and begins no transaction", async () => {
    const { tm, execute } = refusalUseCase("dependency");
    await assert.rejects(
      () =>
        execute({
          source_module: "s",
          target_module: "t",
          dry_run: "yes",
        }),
      (error: Error) => {
        assert.equal(error.message, "dry_run must be a boolean");
        return true;
      },
    );
    assert.equal(tm.beginCalls, 0);
  });
});

describe("hostile-input refusal", () => {
  it("refuses every hostile shape for both tools and begins no transaction", async () => {
    const oversized = {
      context_name: "x".repeat(4097),
      adapter_name: "a",
      port_name: "p",
    };
    // An object literal would set the prototype instead of an own key, so
    // the polluting-key case is built by parsing JSON.
    const polluting = JSON.parse(
      `{"${POLLUTING_KEY}": {"v": 1}, "context_name": "c", "adapter_name": "a", "port_name": "p"}`,
    ) as Record<string, unknown>;
    const cases: Array<unknown> = [
      null,
      undefined,
      "not-an-object",
      42,
      ["a", "b"],
      { length: 1, 0: "x" },
      oversized,
      polluting,
    ];
    for (const [index, args] of cases.entries()) {
      const adapter = refusalUseCase("adapter");
      await assert.rejects(
        () => adapter.execute(args),
        Error,
        `adapter case ${index}`,
      );
      assert.equal(adapter.tm.beginCalls, 0, `adapter case ${index}`);
      const dependency = refusalUseCase("dependency");
      await assert.rejects(
        () => dependency.execute(args),
        Error,
        `dependency case ${index}`,
      );
      assert.equal(dependency.tm.beginCalls, 0, `dependency case ${index}`);
    }
  });

  it("reports the exact refusal text for a non-plain object", async () => {
    const { execute } = refusalUseCase("adapter");
    await assert.rejects(
      () => execute([1, 2, 3]),
      (error: Error) => {
        assert.equal(error.message, "input must be a plain object");
        return true;
      },
    );
  });

  it("reports the exact refusal text for an array-like object", async () => {
    const { execute } = refusalUseCase("dependency");
    await assert.rejects(
      () => execute({ length: 1, 0: "x" }),
      (error: Error) => {
        assert.equal(error.message, "input must be a plain object");
        return true;
      },
    );
  });

  it("reports the exact refusal text for a prototype-polluting key", async () => {
    const polluting = JSON.parse(
      `{"${POLLUTING_KEY}": {"v": 1}, "source_module": "s", "target_module": "t"}`,
    );
    const { execute } = refusalUseCase("dependency");
    await assert.rejects(
      () => execute(polluting),
      (error: Error) => {
        assert.equal(error.message, "input contains forbidden key");
        return true;
      },
    );
  });

  it("never invokes a throwing getter and refuses the input", async () => {
    let getterCalls = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "context_name", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("getter must never be invoked");
      },
    });
    const { tm, execute } = refusalUseCase("adapter");
    await assert.rejects(
      () => execute(hostile),
      (error: Error) => {
        assert.equal(
          error.message,
          "input must not contain accessor properties",
        );
        return true;
      },
    );
    assert.equal(getterCalls, 0);
    assert.equal(tm.beginCalls, 0);
  });

  it("refuses when removeAdapterToolUseCase is missing from deps", async () => {
    const result = await toolRegistry
      .get(REMOVE_ADAPTER)!
      .handler(
        { context_name: "c", adapter_name: "a", port_name: "p" },
        {} as unknown as MCPServerAdapterDependencies,
      );
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /required/);
  });

  it("refuses when removeDependencyToolUseCase is missing from deps", async () => {
    const result = await toolRegistry
      .get(REMOVE_DEPENDENCY)!
      .handler(
        { source_module: "s", target_module: "t" },
        {} as unknown as MCPServerAdapterDependencies,
      );
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /required/);
  });

  it("refuses when the port is present but execute is not a function", async () => {
    const result = await toolRegistry.get(REMOVE_ADAPTER)!.handler(
      { context_name: "c", adapter_name: "a", port_name: "p" },
      removalDeps({
        removeAdapterToolUseCase: {} as never,
      }),
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]!.text, /execute is required/);
  });

  it("reports the use case's thrown error message as isError content", async () => {
    const result = await toolRegistry.get(REMOVE_DEPENDENCY)!.handler(
      { source_module: "s", target_module: "t" },
      removalDeps({
        removeDependencyToolUseCase: {
          async execute() {
            throw new Error("boom from use case");
          },
        },
      }),
    );
    assert.equal(result.isError, true);
    assert.equal(result.content[0]!.text, "boom from use case");
  });

  // Residual risk, documented per the hostile-input rule: a Proxy whose
  // traps forward consistently in every trap is indistinguishable from its
  // plain target and is accepted by both handlers. No Proxy detection is
  // attempted — behaviour is unchanged for this input class by design. The
  // test below pins that accepted-residual behaviour so a future change is
  // a conscious decision, not an accident.
  it("accepts a consistent-trap Proxy as the documented residual", async () => {
    const target = {
      context_name: "alpha-context",
      adapter_name: "beta_adapter",
      port_name: "gamma_port",
      dry_run: true,
    };
    const proxy = new Proxy(target, {
      get(t, prop, receiver) {
        return Reflect.get(t, prop, receiver);
      },
      has(t, prop) {
        return Reflect.has(t, prop);
      },
      ownKeys(t) {
        return Reflect.ownKeys(t);
      },
      getOwnPropertyDescriptor(t, prop) {
        return Object.getOwnPropertyDescriptor(t, prop);
      },
      getPrototypeOf(t) {
        return Object.getPrototypeOf(t);
      },
    });
    const result = await toolRegistry
      .get(REMOVE_ADAPTER)!
      .handler(proxy, removalDeps());
    assert.equal(result.isError, undefined);
    const parsed = parseContent(result);
    assert.equal(parsed.dryRun, true);
  });
});

// ---------------------------------------------------------------------------
// Dry-run read-only manifest checks (remove-adapter / remove-dependency /
// remove-port). Real ManifestWriteAdapter against a temp workspace manifest,
// byte-captured before and after, plus direct use-case guard tests.
// ---------------------------------------------------------------------------

const DRY_RUN_MANIFEST = {
  version: "1.0",
  bounded_contexts: [
    {
      name: "billing",
      type: "core" as const,
      description: "",
      depends_on: ["shipping"],
      layers: {
        domain: {},
        application: { ports: { in: [], out: ["PaymentPort"] } },
        infrastructure: { adapters: ["PaymentAdapter"] },
      },
    },
    {
      name: "shipping",
      type: "core" as const,
      description: "",
      layers: {
        domain: {},
        application: { ports: { in: [], out: [] } },
        infrastructure: { adapters: [] },
      },
    },
  ],
};

async function withDryRunWorkspace<T>(
  manifest: Record<string, unknown> | null,
  fn: (workspaceRoot: string, manifestPath: string) => Promise<T>,
): Promise<T> {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "removal-dry-run-test-"),
  );
  const manifestPath = path.join(tmpDir, ".architecture", "manifest.yaml");
  if (manifest !== null) {
    await fs.mkdir(path.join(tmpDir, ".architecture"), { recursive: true });
    await fs.writeFile(
      manifestPath,
      yaml.dump(manifest, { indent: 2, sortKeys: false, lineWidth: 0 }),
      "utf-8",
    );
  }
  try {
    return await fn(tmpDir, manifestPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function manifestBytes(manifestPath: string): Promise<Buffer> {
  return fs.readFile(manifestPath);
}

function msg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

describe("removal dry-run against a real manifest", () => {
  it("dry-run succeeds on valid removal for all three tools, invokes read-only validation, and leaves manifest bytes unchanged", async () => {
    await withDryRunWorkspace(
      DRY_RUN_MANIFEST,
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const tm = new InMemoryTransactionManager();
        const adapterUseCase = new RemoveAdapterToolUseCase(tm, adapter);
        const dependencyUseCase = new RemoveDependencyToolUseCase(tm, adapter);
        const portUseCase = new RemovePortToolUseCase(tm, adapter);

        const adapterResult = await adapterUseCase.execute({
          context_name: "billing",
          adapter_name: "PaymentAdapter",
          port_name: "PaymentPort",
          dry_run: true,
        });
        assert.equal(adapterResult.dryRun, true);
        assert.equal(adapterResult.removed, false);

        const dependencyResult = await dependencyUseCase.execute({
          source_module: "billing",
          target_module: "shipping",
          dry_run: true,
        });
        assert.equal(dependencyResult.dryRun, true);
        assert.equal(dependencyResult.removed, false);

        const portResult = await portUseCase.execute({
          context_name: "billing",
          port_name: "PaymentPort",
          direction: "outbound",
          dry_run: true,
        });
        assert.equal(portResult.dryRun, true);
        assert.equal(portResult.removed, false);

        // Read-only: no transaction was ever begun and the manifest bytes
        // on disk are exactly what they were before the dry-runs.
        assert.equal(tm.list().length, 0);
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));

        // Same dry-runs through a spy port: the read-only validation method
        // is invoked once per tool and no write method ever runs.
        const spy = new ManifestWriteSpy();
        const spyTm = new InMemoryTransactionManager();
        await new RemoveAdapterToolUseCase(spyTm, spy).execute({
          context_name: "billing",
          adapter_name: "PaymentAdapter",
          port_name: "PaymentPort",
          dry_run: true,
        });
        await new RemoveDependencyToolUseCase(spyTm, spy).execute({
          source_module: "billing",
          target_module: "shipping",
          dry_run: true,
        });
        await new RemovePortToolUseCase(spyTm, spy).execute({
          context_name: "billing",
          port_name: "PaymentPort",
          direction: "outbound",
          dry_run: true,
        });
        assert.equal(spy.validateRemoveAdapterCalls.length, 1);
        assert.deepEqual(spy.validateRemoveAdapterCalls[0], {
          contextName: "billing",
          adapterName: "PaymentAdapter",
          portName: "PaymentPort",
        });
        assert.equal(spy.validateRemoveDependencyCalls.length, 1);
        assert.deepEqual(spy.validateRemoveDependencyCalls[0], {
          sourceModule: "billing",
          targetModule: "shipping",
        });
        assert.equal(spy.validateRemovePortCalls.length, 1);
        assert.deepEqual(spy.validateRemovePortCalls[0], {
          contextName: "billing",
          portName: "PaymentPort",
          direction: "out",
        });
        assert.equal(spy.writes.length, 0);
      },
    );
  });

  it("dry-run refuses adapter removal when manifest state would fail accept and leaves bytes unchanged", async () => {
    await withDryRunWorkspace(
      DRY_RUN_MANIFEST,
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const useCase = new RemoveAdapterToolUseCase(
          new InMemoryTransactionManager(),
          adapter,
        );
        await assert.rejects(
          () =>
            useCase.execute({
              context_name: "billing",
              adapter_name: "GhostAdapter",
              port_name: "PaymentPort",
              dry_run: true,
            }),
          (error: unknown) => {
            assert.match(
              msg(error),
              /Adapter not found in context billing: GhostAdapter\./,
            );
            return true;
          },
        );
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });

  it("dry-run refuses dependency removal when manifest state would fail accept and leaves bytes unchanged", async () => {
    await withDryRunWorkspace(
      DRY_RUN_MANIFEST,
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const useCase = new RemoveDependencyToolUseCase(
          new InMemoryTransactionManager(),
          adapter,
        );
        await assert.rejects(
          () =>
            useCase.execute({
              source_module: "shipping",
              target_module: "billing",
              dry_run: true,
            }),
          (error: unknown) => {
            assert.match(
              msg(error),
              /Dependency not found: shipping does not depend on billing\./,
            );
            return true;
          },
        );
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });

  it("dry-run refuses port removal when context is missing and leaves bytes unchanged", async () => {
    await withDryRunWorkspace(
      DRY_RUN_MANIFEST,
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const useCase = new RemovePortToolUseCase(
          new InMemoryTransactionManager(),
          adapter,
        );
        await assert.rejects(
          () =>
            useCase.execute({
              context_name: "nope",
              port_name: "PaymentPort",
              direction: "outbound",
              dry_run: true,
            }),
          (error: unknown) => {
            assert.equal(msg(error), "Bounded context not found: nope");
            return true;
          },
        );
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });

  it("dry-run refuses when manifest file cannot be read for all three removal tools", async () => {
    await withDryRunWorkspace(null, async (workspaceRoot) => {
      const adapter = new ManifestWriteAdapter(workspaceRoot);
      // Makes the first check the last to answer, so that a case started
      // before it is awaited would reject with nothing listening.
      const validate = adapter.validateRemoveAdapter.bind(adapter);
      adapter.validateRemoveAdapter = async (command) => {
        await new Promise((done) => setTimeout(done, 50));
        return validate(command);
      };
      const tm = new InMemoryTransactionManager();
      const cases = [
        () =>
          new RemoveAdapterToolUseCase(tm, adapter).execute({
            context_name: "billing",
            adapter_name: "PaymentAdapter",
            port_name: "PaymentPort",
            dry_run: true,
          }),
        () =>
          new RemoveDependencyToolUseCase(tm, adapter).execute({
            source_module: "billing",
            target_module: "shipping",
            dry_run: true,
          }),
        () =>
          new RemovePortToolUseCase(tm, adapter).execute({
            context_name: "billing",
            port_name: "PaymentPort",
            direction: "outbound",
            dry_run: true,
          }),
      ];
      for (const [index, run] of cases.entries()) {
        await assert.rejects(run, (error: unknown) => {
          assert.match(msg(error), /ENOENT/, `case ${index}`);
          return true;
        });
      }
    });
  });

  it("dry-run refuses when manifest collection is not an array", async () => {
    // A top-level non-array is refused earlier by the manifest schema; the
    // reachable in-class refusal through the real adapter is the overlength
    // array, which the schema passes and assertRealArray refuses.
    const contexts = Array.from({ length: 4097 }, (_, i) => ({
      name: `ctx-${i}`,
    }));
    await withDryRunWorkspace(
      { version: "1.0", bounded_contexts: contexts },
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const tm = new InMemoryTransactionManager();
        await assert.rejects(
          () =>
            new RemoveAdapterToolUseCase(tm, adapter).execute({
              context_name: "ctx-0",
              adapter_name: "PaymentAdapter",
              port_name: "PaymentPort",
              dry_run: true,
            }),
          (error: unknown) => {
            assert.equal(
              msg(error),
              "bounded_contexts exceeds maximum length of 4096.",
            );
            return true;
          },
        );
        await assert.rejects(
          () =>
            new RemoveDependencyToolUseCase(tm, adapter).execute({
              source_module: "ctx_0",
              target_module: "ctx_1",
              dry_run: true,
            }),
          (error: unknown) => {
            assert.equal(
              msg(error),
              "bounded_contexts exceeds maximum length of 4096.",
            );
            return true;
          },
        );
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });

  it("dry-run refuses when manifest read port returns failure or rejects", async () => {
    const tm = new InMemoryTransactionManager();
    const failing = new ManifestWriteSpy();
    failing.validateRemoveAdapterResult = {
      success: false,
      error: new Error("manifest read failed"),
    };
    await assert.rejects(
      () =>
        new RemoveAdapterToolUseCase(tm, failing).execute({
          context_name: "billing",
          adapter_name: "PaymentAdapter",
          port_name: "PaymentPort",
          dry_run: true,
        }),
      (error: unknown) => {
        assert.equal(msg(error), "manifest read failed");
        return true;
      },
    );
    const rejecting = new ManifestWriteSpy();
    rejecting.validateRemoveDependency = async () => {
      throw new Error("port read rejected");
    };
    await assert.rejects(
      () =>
        new RemoveDependencyToolUseCase(tm, rejecting).execute({
          source_module: "billing",
          target_module: "shipping",
          dry_run: true,
        }),
      (error: unknown) => {
        assert.equal(msg(error), "port read rejected");
        return true;
      },
    );
  });

  it("dry-run refuses when ManifestWritePort or its validation method is missing", async () => {
    const tm = new InMemoryTransactionManager();
    const cases = [
      {
        run: () =>
          new RemoveAdapterToolUseCase(tm).execute({
            context_name: "billing",
            adapter_name: "PaymentAdapter",
            port_name: "PaymentPort",
            dry_run: true,
          }),
        method: "validateRemoveAdapter",
      },
      {
        run: () =>
          new RemoveDependencyToolUseCase(tm, {} as never).execute({
            source_module: "billing",
            target_module: "shipping",
            dry_run: true,
          }),
        method: "validateRemoveDependency",
      },
      {
        run: () =>
          new RemovePortToolUseCase(tm, {} as never).execute({
            context_name: "billing",
            port_name: "PaymentPort",
            direction: "outbound",
            dry_run: true,
          }),
        method: "validateRemovePort",
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      await assert.rejects(testCase.run, (error: unknown) => {
        assert.equal(
          msg(error),
          `Dry-run check could not be run: ManifestWritePort.${testCase.method} is not available.`,
          `case ${index}`,
        );
        return true;
      });
    }
  });

  it("dry-run reports no-op when port is not declared in context and leaves bytes unchanged", async () => {
    await withDryRunWorkspace(
      DRY_RUN_MANIFEST,
      async (workspaceRoot, manifestPath) => {
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const useCase = new RemovePortToolUseCase(
          new InMemoryTransactionManager(),
          adapter,
        );
        const result = await useCase.execute({
          context_name: "billing",
          port_name: "GhostPort",
          direction: "inbound",
          dry_run: true,
        });
        assert.equal(result.dryRun, true);
        assert.equal(result.removed, false);
        assert.equal(
          result.message,
          "Dry-run: port GhostPort is not declared in billing.",
        );
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });

  it("dry-run refuses a split index manifest layout for all three tools", async () => {
    await withDryRunWorkspace(
      {
        version: "2.0",
        description: "Test index manifest",
        bounded_contexts: [
          {
            name: "billing",
            file: "contexts/core/billing/context.yaml",
          },
        ],
      },
      async (workspaceRoot, manifestPath) => {
        await fs.mkdir(
          path.join(
            workspaceRoot,
            ".architecture",
            "contexts",
            "core",
            "billing",
          ),
          { recursive: true },
        );
        await fs.writeFile(
          path.join(
            workspaceRoot,
            ".architecture",
            "contexts",
            "core",
            "billing",
            "context.yaml",
          ),
          yaml.dump(DRY_RUN_MANIFEST.bounded_contexts[0], {
            indent: 2,
            sortKeys: false,
            lineWidth: 0,
          }),
          "utf-8",
        );
        const before = await manifestBytes(manifestPath);
        const adapter = new ManifestWriteAdapter(workspaceRoot);
        const tm = new InMemoryTransactionManager();
        const cases = [
          () =>
            new RemoveAdapterToolUseCase(tm, adapter).execute({
              context_name: "billing",
              adapter_name: "PaymentAdapter",
              port_name: "PaymentPort",
              dry_run: true,
            }),
          () =>
            new RemoveDependencyToolUseCase(tm, adapter).execute({
              source_module: "billing",
              target_module: "shipping",
              dry_run: true,
            }),
          () =>
            new RemovePortToolUseCase(tm, adapter).execute({
              context_name: "billing",
              port_name: "PaymentPort",
              direction: "outbound",
              dry_run: true,
            }),
        ];
        for (const [index, run] of cases.entries()) {
          await assert.rejects(run, (error: unknown) => {
            assert.match(
              msg(error),
              /split \(v2\.0 index\) manifest/,
              `case ${index}`,
            );
            return true;
          });
        }
        const after = await manifestBytes(manifestPath);
        assert.ok(before.equals(after));
      },
    );
  });
});

describe("RemovePortToolUseCase direct input guards", () => {
  it("refuses blank fields and invalid direction directly in RemovePortToolUseCase", async () => {
    const tm = new InMemoryTransactionManager();
    const useCase = new RemovePortToolUseCase(tm);
    await assert.rejects(
      () =>
        useCase.execute({
          context_name: "  ",
          port_name: "PaymentPort",
          direction: "outbound",
        }),
      (error: unknown) => {
        assert.equal(msg(error), "context_name and port_name are required");
        return true;
      },
    );
    await assert.rejects(
      () =>
        useCase.execute({
          context_name: "billing",
          port_name: "",
          direction: "outbound",
        }),
      (error: unknown) => {
        assert.equal(msg(error), "context_name and port_name are required");
        return true;
      },
    );
    await assert.rejects(
      () =>
        useCase.execute({
          context_name: "billing",
          port_name: "PaymentPort",
          direction: "sideways" as never,
        }),
      (error: unknown) => {
        assert.equal(msg(error), "direction must be inbound or outbound");
        return true;
      },
    );
  });

  it("refuses null, non-plain objects, and forbidden keys directly in RemovePortToolUseCase", async () => {
    const tm = new InMemoryTransactionManager();
    const useCase = new RemovePortToolUseCase(tm);
    const polluting = JSON.parse(
      `{"${POLLUTING_KEY}": {"v": 1}, "context_name": "c", "port_name": "p", "direction": "inbound"}`,
    ) as Record<string, unknown>;
    const cases: Array<[unknown, string]> = [
      [null, "input must be a plain object"],
      [undefined, "input must be a plain object"],
      [["a"], "input must be a plain object"],
      [{ length: 1, 0: "x" }, "input must be a plain object"],
      [polluting, "input contains forbidden key"],
    ];
    for (const [index, [input, expected]] of cases.entries()) {
      await assert.rejects(
        () => (useCase.execute as (input: unknown) => Promise<unknown>)(input),
        (error: unknown) => {
          assert.equal(msg(error), expected, `case ${index}`);
          return true;
        },
      );
    }
  });

  it("never invokes a throwing getter when RemovePortToolUseCase is called directly", async () => {
    const tm = new InMemoryTransactionManager();
    const useCase = new RemovePortToolUseCase(tm);
    let getterCalls = 0;
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "context_name", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("getter must never be invoked");
      },
    });
    await assert.rejects(
      () => (useCase.execute as (input: unknown) => Promise<unknown>)(hostile),
      (error: unknown) => {
        assert.equal(msg(error), "input must not contain accessor properties");
        return true;
      },
    );
    assert.equal(getterCalls, 0);
  });
});
