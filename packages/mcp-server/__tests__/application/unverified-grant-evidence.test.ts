/**
 * Calls without a verified grant, on a real temporary tree: the real signature
 * check, trace writer and proposal workspace, then `hexagen evidence pack` over
 * the trace they wrote. The fixture has no `.architecture/manifest.yaml`, so
 * the trace is chained.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryTransactionManager } from "@hexagen/transaction-system";
import { runEvidencePack } from "../../../sync/src/commands/evidence/pack.js";
import {
  canonicalGrantPayload,
  type Grant,
} from "../../src/application/kernel/grant.js";
import { AcceptTransactionToolUseCase } from "../../src/application/use-cases/accept-transaction-tool.use-case.js";
import { CreateContextToolUseCase } from "../../src/application/use-cases/create-context-tool.use-case.js";
import { ProposePatchToolUseCase } from "../../src/application/use-cases/propose-patch-tool.use-case.js";
import { GrantSignatureAdapter } from "../../src/infrastructure/adapters/grant-signature.adapter.js";
import { ProposalWorkspaceAdapter } from "../../src/infrastructure/adapters/proposal-workspace.adapter.js";
import { TraceWriteAdapter } from "../../src/infrastructure/adapters/trace-write.adapter.js";

const NOW = new Date("2026-10-02T12:00:00.000Z");
const KEY = randomBytes(32).toString("hex");
const OTHER_KEY = randomBytes(32).toString("hex");
const TOOL = "hexagen_propose_patch";
const PATCH =
  "diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";

function sign(over: Partial<Grant> = {}, key: string = KEY): Grant {
  const grant: Grant = {
    id: "grant-1",
    principal: "fde",
    agent: "agent",
    paths: ["src/"],
    tools: [TOOL],
    mode: "propose",
    expires_at: "2026-10-03T00:00:00.000Z",
    ...over,
  };
  const signature = createHmac("sha256", Buffer.from(key, "hex"))
    .update(canonicalGrantPayload(grant))
    .digest("hex");
  return { ...grant, signature };
}

let root: string;
let keyFile: string;
let grantFile: string;
let propose: ProposePatchToolUseCase;

function put(rel: string, text: string): void {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}

function trace(): Array<Record<string, unknown>> {
  const file = path.join(root, ".hexagen", "evidence", "trace.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const pack = () =>
  runEvidencePack({
    root,
    trace: path.join(root, ".hexagen", "evidence", "trace.jsonl"),
    grantFiles: [grantFile],
    out: ".hexagen/bundle.zip",
    keyFile,
    env: {},
    now: () => NOW,
  });

const UNVERIFIED: ReadonlyArray<readonly [string, () => unknown]> = [
  ["no grant", () => undefined],
  ["an unsigned grant", () => ({ ...sign(), signature: undefined })],
  ["a mistyped grant id", () => ({ ...sign(), id: "grant-l" })],
  ["a grant signed with another key", () => sign({}, OTHER_KEY)],
  ["an id that is not a string", () => sign({ id: 7 as unknown as string })],
  ["an empty id", () => sign({ id: "" })],
];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "unverified-grant-"));
  keyFile = path.join(root, "engagement.key");
  writeFileSync(keyFile, KEY);
  grantFile = path.join(root, "grant-1.json");
  writeFileSync(grantFile, JSON.stringify(sign()));
  put("src/a.ts", "a\n");
  put(
    ".hexagen/slice.json",
    JSON.stringify({
      schemaVersion: "1.0.0",
      id: "slice-7",
      repo: { commit: "abc1234" },
      paths: ["src/"],
      excludes: [],
      createdBy: "fde",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  propose = new ProposePatchToolUseCase(
    new ProposalWorkspaceAdapter(root),
    new TraceWriteAdapter(root),
    new GrantSignatureAdapter(root, { keyFile, env: {} }),
    () => NOW,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("a call without a verified grant", () => {
  it.each(UNVERIFIED)(
    "is refused for %s, and the pack is still produced and lists it as a denial",
    async (_name, grant) => {
      const refused = await propose.execute({
        patch: PATCH,
        grant: grant() as Grant | undefined,
      });
      expect(refused.allowed).toBe(false);
      const [line] = trace();
      expect(line).toMatchObject({ kind: "grant_missing", tool: TOOL });
      expect(line?.grant_id).toBeUndefined();

      const packed = await pack();
      expect(packed.messages.join("\n")).toMatch(/1 denial/);
      expect(packed.exitCode).toBe(0);
      expect(packed.verdicts?.map((v) => [v.kind, v.valid])).toEqual([
        ["denial", true],
      ]);
    },
  );

  it("never produces a completed line", async () => {
    for (const [, grant] of UNVERIFIED) {
      await propose.execute({
        patch: PATCH,
        grant: grant() as Grant | undefined,
      });
    }
    expect(trace().map((l) => l.kind)).toEqual(
      UNVERIFIED.map(() => "grant_missing"),
    );
  });

  it("names the grant in a refusal made after verification", async () => {
    await propose.execute({
      patch: PATCH,
      grant: sign({ tools: ["hexagen_create_context"] }),
    });
    expect(trace()[0]).toMatchObject({
      grant_id: "grant-1",
      halt_reason: "grant_denied",
    });
    expect((await pack()).exitCode).toBe(0);
  });

  it("says in the reply when a repository with a manifest keeps no record", async () => {
    put(".architecture/manifest.yaml", "system: demo\n");
    const refused = await propose.execute({ patch: PATCH });
    expect(refused).toMatchObject({ allowed: false, code: "grant_missing" });
    expect(!refused.allowed && refused.trace_note).toMatch(/not recorded/);
    expect(trace()).toEqual([]);
  });

  it.each(UNVERIFIED)(
    "leaves a pack that still works after a refused accept with %s",
    async (_name, grant) => {
      const transactions = new InMemoryTransactionManager();
      const unused = {} as never;
      const accept = new AcceptTransactionToolUseCase(
        transactions,
        unused,
        unused,
        unused,
        new TraceWriteAdapter(root),
        new GrantSignatureAdapter(root, { keyFile, env: {} }),
        () => NOW,
      );
      const proposed = await new CreateContextToolUseCase(transactions).execute(
        {
          name: "billing",
          type: "core",
        },
      );
      const result = await accept.execute({
        transaction_id: proposed.transactionId ?? "",
        grant: grant() as Grant | undefined,
        goal_id: 5 as unknown as string,
      });
      expect(result.success).toBe(false);
      expect(trace()[0]).toMatchObject({ kind: "grant_missing" });
      expect(trace()[0]).not.toHaveProperty("goal_id");
      expect((await pack()).exitCode).toBe(0);
    },
  );
});
