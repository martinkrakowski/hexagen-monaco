import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  ExecuteStructuredConfigGenerationUseCase,
  MAX_STRUCTURED_CONFIG_CHARS,
  type AssembledManifest,
} from "@hexagen/agentic-interaction";

/**
 * What the route checks on the request before it takes a quota unit and starts
 * the pipeline. The pipeline itself is replaced; the per-IP limiter is real,
 * so every request gets its own address.
 */

const quota = vi.hoisted(() => ({ enforceDailyQuota: vi.fn() }));
vi.mock("../../../../../../lib/enforce-quota", () => quota);

const { POST } = await import("../route");

const URL_ = "http://localhost/api/manifest/generate/spec";
// Mirrors MAX_REQUEST_BYTES in the route: six bytes a character plus 64 KiB.
const MAX_REQUEST_BYTES = MAX_STRUCTURED_CONFIG_CHARS * 6 + 64 * 1024;

let execute: ReturnType<typeof vi.spyOn>;
let requests = 0;

beforeEach(() => {
  quota.enforceDailyQuota.mockReset();
  quota.enforceDailyQuota.mockReturnValue({ ok: true, headers: {} });
  execute = vi
    .spyOn(ExecuteStructuredConfigGenerationUseCase.prototype, "execute")
    .mockResolvedValue({
      success: true,
      value: { yaml: "a: 1\n", parsedObject: {} } as AssembledManifest,
      validation: { errors: [], warnings: [], passed: true },
      transactionId: "txn",
    });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function post(
  body: string | ReadableStream<Uint8Array>,
  headers: Record<string, string> = {},
): Promise<Response> {
  requests += 1;
  return POST(
    new NextRequest(URL_, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": `10.16.${requests >> 8}.${requests & 255}`,
        ...headers,
      },
      body,
      duplex: "half",
    }),
  );
}

async function expectRefused(
  response: Response,
  status: number,
  message: RegExp,
): Promise<void> {
  expect(response.status).toBe(status);
  const body = (await response.json()) as { type: string; message: string };
  expect(body.type).toBe("error");
  expect(body.message).toMatch(message);
  expect(quota.enforceDailyQuota).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
}

async function expectAccepted(
  response: Response,
  config: string,
): Promise<void> {
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"done"');
  expect(quota.enforceDailyQuota).toHaveBeenCalledTimes(1);
  // Compared by identity of content, without printing 200,000 characters.
  expect(execute.mock.calls[0]?.[0] === config).toBe(true);
}

describe("POST /api/manifest/generate/spec — config length", () => {
  it("accepts a config of exactly the limit", async () => {
    const config = "x".repeat(MAX_STRUCTURED_CONFIG_CHARS);
    await expectAccepted(await post(JSON.stringify({ config })), config);
  });

  it("refuses one character more, without using quota", async () => {
    const config = "x".repeat(MAX_STRUCTURED_CONFIG_CHARS + 1);
    await expectRefused(
      await post(JSON.stringify({ config })),
      400,
      /^Config is too large \(exceeds 200,000 characters\)\.$/,
    );
  });

  it("accepts a multi-byte config at the limit", async () => {
    const config = "界".repeat(MAX_STRUCTURED_CONFIG_CHARS);
    await expectAccepted(await post(JSON.stringify({ config })), config);
  });

  it("accepts a config at the limit with every character escaped", async () => {
    const config = "界".repeat(MAX_STRUCTURED_CONFIG_CHARS);
    const body = `{"config":"${"\\u754c".repeat(MAX_STRUCTURED_CONFIG_CHARS)}"}`;
    await expectAccepted(await post(body), config);
  });
});

describe("POST /api/manifest/generate/spec — request body", () => {
  it("refuses a declared length over the ceiling before reading", async () => {
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    await expectRefused(
      await post(body, { "Content-Length": String(MAX_REQUEST_BYTES + 1) }),
      413,
      /^Request body is too large$/,
    );
    expect(pull).not.toHaveBeenCalled();
  });

  it("stops reading a body without a declared length at the ceiling", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sent = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    await expectRefused(await post(body), 413, /^Request body is too large$/);
    expect(cancel).toHaveBeenCalled();
    expect(sent).toBeLessThanOrEqual(MAX_REQUEST_BYTES + 2 * chunk.byteLength);
  });

  it("refuses a body that breaks off", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("disconnected"));
      },
    });
    await expectRefused(
      await post(body),
      400,
      /^Could not read the request body$/,
    );
  });

  it.each([
    ["", /^Invalid JSON$/],
    ["{", /^Invalid JSON$/],
    ['{"config":', /^Invalid JSON$/],
    ["null", /^Body must be a JSON object$/],
    ["[]", /^Body must be a JSON object$/],
    ["7", /^Body must be a JSON object$/],
    ['"text"', /^Body must be a JSON object$/],
    ["{}", /^Missing config$/],
    ['{"config":""}', /^Missing config$/],
    ['{"config":null}', /^Missing config$/],
    ['{"config":["a"]}', /^Missing config$/],
  ])("refuses the body %j with %s", async (body, message) => {
    await expectRefused(await post(body), 400, message);
  });
});

describe("POST /api/manifest/generate/spec — context count", () => {
  it("refuses a config over the context limit, without using quota", async () => {
    const config =
      "bounded_contexts:\n" +
      Array.from({ length: 65 }, (_, i) => `  - name: Context${i}\n`).join("");
    await expectRefused(
      await post(JSON.stringify({ config })),
      400,
      /^Config declares too many bounded contexts: 65 \(limit: 64\)/,
    );
  });
});
