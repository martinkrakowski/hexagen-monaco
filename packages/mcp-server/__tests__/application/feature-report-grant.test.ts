/**
 * The three feature-report tools end to end on a real temporary tree: the real
 * signature check, report files and trace writer, no spies. The fixture has no
 * `.architecture/manifest.yaml`, so the trace is chained.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runEvidencePack } from "../../../sync/src/commands/evidence/pack.js";
import {
  canonicalGrantPayload,
  type Grant,
} from "../../src/application/kernel/grant.js";
import { MAX_TEXT_ARGUMENT_BYTES } from "../../src/application/kernel/authorise-direct-write.js";
import type { TraceWritePort } from "../../src/application/ports/out/trace-write.port.js";
import { InitializeFeatureWorktreeToolUseCase } from "../../src/application/use-cases/initialize-feature-worktree-tool.use-case.js";
import { LogAgentRemediationToolUseCase } from "../../src/application/use-cases/log-agent-remediation-tool.use-case.js";
import { SubmitArchitecturalSpecToolUseCase } from "../../src/application/use-cases/submit-architectural-spec-tool.use-case.js";
import { GrantSignatureAdapter } from "../../src/infrastructure/adapters/grant-signature.adapter.js";
import { ReportGovernanceAdapter } from "../../src/infrastructure/adapters/report-governance.adapter.js";
import { TraceWriteAdapter } from "../../src/infrastructure/adapters/trace-write.adapter.js";
import { toolRegistry } from "../../src/infrastructure/adapters/tools/registry.js";
import type { MCPServerAdapterDependencies } from "../../src/infrastructure/adapters/mcp-server.types.js";

const NOW = new Date("2026-10-02T12:00:00.000Z");
const KEY = randomBytes(32).toString("hex");
const INIT = "hexagen_initialize_feature_worktree";
const SPEC = "hexagen_submit_architectural_spec";
const LOG = "hexagen_log_agent_remediation";

function sign(over: Partial<Grant> = {}): Grant {
  const grant: Grant = {
    id: "grant-1",
    principal: "fde",
    agent: "reviewer",
    paths: [".reports/login/"],
    tools: [INIT, SPEC, LOG],
    mode: "write",
    expires_at: "2026-10-03T00:00:00.000Z",
    ...over,
  };
  const signature = createHmac("sha256", Buffer.from(KEY, "hex"))
    .update(canonicalGrantPayload(grant))
    .digest("hex");
  return { ...grant, signature };
}

let root: string;
let keyFile: string;
let deps: MCPServerAdapterDependencies;

function build(traceWritePort: TraceWritePort = new TraceWriteAdapter(root)) {
  const port = new ReportGovernanceAdapter(root);
  const signature = new GrantSignatureAdapter(root, { keyFile, env: {} });
  const args = [port, traceWritePort, signature, () => NOW] as const;
  return {
    initializeFeatureWorktreeToolUseCase:
      new InitializeFeatureWorktreeToolUseCase(...args),
    submitArchitecturalSpecToolUseCase: new SubmitArchitecturalSpecToolUseCase(
      ...args,
    ),
    logAgentRemediationToolUseCase: new LogAgentRemediationToolUseCase(...args),
  } as unknown as MCPServerAdapterDependencies;
}

function call(tool: string, args: Record<string, unknown>) {
  const definition = toolRegistry.get(tool);
  if (!definition) throw new Error(`unknown tool ${tool}`);
  return definition.handler(args, deps);
}

function argsFor(tool: string, grant: unknown): Record<string, unknown> {
  return {
    feature_id: "login",
    ...(tool === SPEC ? { spec_content: "spec\n" } : {}),
    ...(tool === LOG ? { remediation_content: "fixed\n" } : {}),
    ...(grant === undefined ? {} : { grant }),
  };
}

function trace(): Array<Record<string, unknown>> {
  const file = path.join(root, ".hexagen", "evidence", "trace.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Every report file, with its text. */
function reports(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = readFileSync(full, "utf-8");
    }
  };
  walk(path.join(root, ".reports"));
  return out;
}

/** A started feature, so that the other two tools have something to write. */
async function start(): Promise<void> {
  const started = await new ReportGovernanceAdapter(
    root,
  ).initializeFeatureWorktree({ featureId: "login" });
  expect(started.phase).toBe("01-blueprint");
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "report-grant-"));
  keyFile = path.join(root, "engagement.key");
  writeFileSync(keyFile, KEY);
  deps = build();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const REFUSED: ReadonlyArray<readonly [string, () => unknown]> = [
  ["no grant", () => undefined],
  ["an unsigned grant", () => ({ ...sign(), signature: undefined })],
  ["an expired grant", () => sign({ expires_at: "2026-10-01T00:00:00.000Z" })],
  ["a revoked grant", () => sign({ revoked_at: "2026-10-02T00:00:00.000Z" })],
  ["a propose grant", () => sign({ mode: "propose" })],
  [
    "a grant that does not list the tool",
    () => sign({ tools: ["hexagen_propose_patch"] }),
  ],
  ["a grant that covers other paths", () => sign({ paths: ["src/"] })],
  ["a grant for another feature", () => sign({ paths: [".reports/billing/"] })],
];

describe.each([INIT, SPEC, LOG])("%s", (tool) => {
  beforeEach(async () => {
    if (tool !== INIT) await start();
  });

  it.each(REFUSED)(
    "is refused with %s, writes nothing and records one denial",
    async (_name, grant) => {
      const before = reports();
      const result = await call(tool, argsFor(tool, grant()));
      expect(result.isError).toBe(true);
      expect(reports()).toEqual(before);
      const lines = trace();
      expect(lines).toHaveLength(1);
      expect(lines[0]?.halt_reason ?? lines[0]?.kind).not.toBe("completed");
    },
  );

  it("writes under a valid grant and records one completed line", async () => {
    const before = reports();
    const result = await call(tool, argsFor(tool, sign()));
    expect(result.isError).toBeUndefined();
    expect(reports()).not.toEqual(before);
    expect(trace()).toHaveLength(1);
    expect(trace()[0]).toMatchObject({
      grant_id: "grant-1",
      halt_reason: "completed",
      goal_id: "login",
      tool_calls: [{ name: tool }],
    });
    const grantFile = path.join(root, "grant-1.json");
    writeFileSync(grantFile, JSON.stringify(sign()));
    mkdirSync(path.join(root, ".hexagen"), { recursive: true });
    const packed = await runEvidencePack({
      root,
      trace: path.join(root, ".hexagen", "evidence", "trace.jsonl"),
      grantFiles: [grantFile],
      out: ".hexagen/bundle.zip",
      keyFile,
      env: {},
      now: () => NOW,
    });
    expect(packed.messages.join("\n")).toMatch(/1 evidence line/);
    expect(packed.exitCode).toBe(0);
  });

  it("writes nothing when the trace cannot be written", async () => {
    deps = build({
      appendLine: async () => ({
        success: false,
        error: new Error("disk full"),
      }),
      appendGrantMissing: async () => ({ success: true, value: undefined }),
    });
    const before = reports();
    const result = await call(tool, argsFor(tool, sign()));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/disk full/);
    expect(reports()).toEqual(before);
  });

  it("refuses a feature id in another format", async () => {
    const before = reports();
    const result = await call(tool, {
      ...argsFor(tool, sign()),
      feature_id: "../login",
    });
    expect(result.isError).toBe(true);
    expect(reports()).toEqual(before);
    expect(trace()).toEqual([]);
  });
});

describe("feature-report text and agent", () => {
  beforeEach(start);

  it.each([
    [SPEC, "spec_content", 7],
    [SPEC, "spec_content", "a".repeat(MAX_TEXT_ARGUMENT_BYTES + 1)],
    [LOG, "remediation_content", undefined],
    [LOG, "agent_id", 7],
  ])(
    "%s refuses a %s that is not text of a fitting size",
    async (tool, name, value) => {
      const before = reports();
      const result = await call(tool, {
        ...argsFor(tool, sign()),
        [name]: value === undefined ? null : value,
      });
      expect(result.isError).toBe(true);
      expect(reports()).toEqual(before);
    },
  );

  it("records the grant's agent", async () => {
    await call(LOG, argsFor(LOG, sign()));
    expect(reports()[".reports/login/04-remediation/report.md"]).toContain(
      "agent: reviewer\n",
    );
  });

  it("refuses an agent_id that differs from the grant's agent", async () => {
    const before = reports();
    const result = await call(LOG, {
      ...argsFor(LOG, sign()),
      agent_id: "someone-else",
    });
    expect(result.isError).toBe(true);
    expect(reports()).toEqual(before);
    expect(trace()[0]).toMatchObject({ halt_reason: "grant_denied" });
  });

  it("adds an error line when the write then fails", async () => {
    await call(SPEC, argsFor(SPEC, sign()));
    const again = await call(SPEC, argsFor(SPEC, sign()));
    expect(again.isError).toBe(true);
    expect(trace().map((l) => l.halt_reason)).toEqual([
      "completed",
      "completed",
      "error",
    ]);
  });
});
