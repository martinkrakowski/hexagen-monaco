import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import type { ScanServer } from "../src/server.js";
import {
  call,
  callerId,
  JobDouble,
  raw,
  start,
  TOKEN,
  until,
  type Call,
} from "./support.js";

let server: ScanServer;
const open: Call[] = [];

/** The server's own view of each request, by caller id. */
const received = new Map<string, IncomingMessage>();
const record = (message: unknown) => {
  const { request } = message as { request: IncomingMessage };
  received.set(String(request.headers["x-scan-caller"]), request);
};
subscribe("http.server.request.start", record);
afterAll(() => unsubscribe("http.server.request.start", record));

/**
 * The bodies have been sent: the server must not have consumed them, and its
 * socket must have stopped taking bytes in long before their end.
 */
async function expectUnread(callers: string[], size: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (const name of callers) {
    const request = received.get(callerId(name))!;
    expect(request.readableDidRead).toBe(false);
    expect(request.socket.bytesRead).toBeLessThan(size / 2);
  }
}

afterEach(async () => {
  received.clear();
  for (const one of open.splice(0)) one.client.destroy();
  await server?.close();
});

function scan(options?: Parameters<typeof call>[1]): Call {
  const one = call(server.port, options);
  open.push(one);
  return one;
}

async function refusal(one: Call) {
  const res = await one.response;
  return { status: res.statusCode, body: await one.next(), res };
}

/** Two running (bodies read, job not done) on a fresh server. */
async function busy(job = new JobDouble(), env?: Record<string, string>) {
  server = await start(job, env);
  const running = [scan({ caller: "one" }), scan({ caller: "two" })];
  for (const one of running) {
    one.send();
    expect(await one.next()).toEqual({ type: "started" });
  }
  await until(() => job.requests.length === 2);
  return { job, running };
}

describe("health and routes", () => {
  it("answers a fixed body without a token", async () => {
    server = await start(undefined);
    const res = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"status":"ok"}\n');
  });

  it.each([
    ["GET", "/v1/scans"],
    ["OPTIONS", "/v1/scans"],
    ["POST", "/health"],
    ["POST", "/v1/scans/"],
    ["GET", "/"],
  ])("answers 404 to %s %s", async (method, path) => {
    server = await start(new JobDouble());
    const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("the token", () => {
  it.each([
    ["no token", ""],
    ["a wrong token", `Bearer ${TOKEN.replace("9", "8")}`],
    ["a token of another length", "Bearer x"],
    ["another scheme", `Basic ${TOKEN}`],
  ])("refuses %s with a 401 and no detail", async (_name, authorization) => {
    const job = new JobDouble();
    server = await start(job);
    const answer = await refusal(scan({ headers: { authorization } }));
    expect(answer.status).toBe(401);
    expect(answer.body).toEqual({ code: "unauthorized" });
    expect(job.requests).toHaveLength(0);
  });
});

describe("without a job", () => {
  it("answers 503 not_ready", async () => {
    server = await start(undefined);
    const answer = await refusal(scan());
    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ code: "not_ready" });
  });
});

describe("a request", () => {
  it.each([
    [415, "bad_content_type", { "content-type": "text/plain" }],
    [400, "bad_caller", { "x-scan-caller": "" }],
    [400, "bad_caller", { "x-scan-caller": "a".repeat(15) }],
    [400, "bad_caller", { "x-scan-caller": "a".repeat(129) }],
    [400, "bad_caller", { "x-scan-caller": `${"a".repeat(16)}!` }],
    [400, "bad_wait", { "x-scan-max-wait-seconds": "1.5" }],
    [400, "bad_wait", { "x-scan-max-wait-seconds": "0" }],
    [413, "body_too_large", { "content-length": "99999999" }],
  ])(
    "is refused with %i %s from its headers",
    async (status, code, headers) => {
      server = await start(new JobDouble());
      const answer = await refusal(scan({ headers }));
      expect([answer.status, answer.body]).toEqual([status, { code }]);
    },
  );

  it("gets the job's result, and the job sees no caller or token", async () => {
    const job = new JobDouble();
    server = await start(job);
    const one = scan({ caller: "secret-caller" });
    one.send();
    expect(await one.next()).toEqual({ type: "started" });
    await until(() => job.requests.length === 1);
    const seen = job.requests[0]!;
    expect(Object.keys(seen).sort()).toEqual(["archive", "signal"]);
    expect(seen.archive.toString()).toBe("zip!");
    for (const secret of [TOKEN, callerId("secret-caller")]) {
      expect(seen.archive.includes(secret)).toBe(false);
      expect(JSON.stringify(seen)).not.toContain(secret);
    }
    job.finish(0);
    expect(await one.next()).toEqual({ type: "done", result: { bytes: 4 } });
  });

  it("gets a bare code when the job fails", async () => {
    server = await start({
      maxBodyBytes: 100,
      run: () => Promise.reject(new Error("/srv/private/path")),
    });
    const one = scan();
    one.send();
    await one.next();
    expect(await one.next()).toEqual({ type: "error", code: "scan_failed" });
  });
});

describe("the queue over HTTP", () => {
  it("holds eight without reading a body and refuses the eleventh", async () => {
    const { job, running } = await busy();
    const size = 4 * 1024 * 1024;
    const waiting = Array.from({ length: 8 }, (_, n) =>
      scan({ caller: `w${n}`, length: size }),
    );
    for (const one of waiting) {
      expect(await one.next()).toEqual({ type: "queued" });
    }
    const eleventh = await refusal(scan({ caller: "late", length: size }));
    expect(eleventh.status).toBe(429);
    expect(eleventh.res.headers["retry-after"]).toBe("60");
    expect(eleventh.body).toEqual({ code: "queue_full" });
    for (const one of waiting) one.send(Buffer.alloc(size));
    await expectUnread(
      waiting.map((_, n) => `w${n}`),
      size,
    );
    expect(job.requests).toHaveLength(2);

    job.finish(0);
    expect(await running[0]!.next()).toMatchObject({ type: "done" });
    expect(await waiting[0]!.next()).toEqual({ type: "started" });
    await until(() => job.requests.length === 3);
    expect(job.requests[2]!.archive).toHaveLength(size);
  });

  it("refuses the third job of one caller, not another's", async () => {
    await busy();
    const second = scan({ caller: "one" });
    expect(await second.next()).toEqual({ type: "queued" });
    const third = await refusal(scan({ caller: "one" }));
    expect([third.status, third.body]).toEqual([429, { code: "caller_limit" }]);
    expect(await scan({ caller: "three" }).next()).toEqual({ type: "queued" });
  });

  it("drops a job after the wait with its code, body unread", async () => {
    const { job } = await busy();
    const size = 4 * 1024 * 1024;
    const one = scan({
      caller: "w",
      length: size,
      headers: { "x-scan-max-wait-seconds": "1" },
    });
    expect(await one.next()).toEqual({ type: "queued" });
    one.send(Buffer.alloc(size));
    await expectUnread(["w"], size);
    expect(await one.next()).toEqual({
      type: "error",
      code: "queue_wait_expired",
    });
    expect(job.requests).toHaveLength(2);
  });

  it("frees the place when a waiting caller leaves", async () => {
    const { job } = await busy(new JobDouble(), {
      SCAN_WORKER_MAX_WAITING: "1",
      SCAN_WORKER_HEARTBEAT_MS: "50",
    });
    const size = 4 * 1024 * 1024;
    const gone = scan({ caller: "gone", length: size });
    expect(await gone.next()).toEqual({ type: "queued" });
    // More than the buffers hold, so the server's socket is paused.
    gone.client.write(Buffer.alloc(size - 1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    gone.client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await scan({ caller: "next" }).next()).toEqual({ type: "queued" });
    expect(job.requests).toHaveLength(2);
  });

  it("stops the job of a caller who leaves and starts the next", async () => {
    const { job, running } = await busy();
    const next = scan({ caller: "w" });
    expect(await next.next()).toEqual({ type: "queued" });
    running[0]!.client.destroy();
    expect(await next.next()).toEqual({ type: "started" });
    expect(job.requests[0]!.signal.aborted).toBe(true);
  });
});

describe("limits of the server", () => {
  it("cuts a slow body at the read deadline and frees the place", async () => {
    const job = new JobDouble();
    server = await start(job, {
      SCAN_WORKER_BODY_TIMEOUT_MS: "200",
      SCAN_WORKER_MAX_RUNNING: "1",
    });
    const slow = scan({ caller: "slow" });
    slow.client.write("zi");
    expect(await slow.next()).toEqual({ type: "started" });
    expect(await slow.next()).toEqual({ type: "error", code: "body_timeout" });
    expect(await scan({ caller: "next" }).next()).toEqual({ type: "started" });
    expect(job.requests).toHaveLength(0);
  });

  it("cuts a body with no stated length that passes the cap", async () => {
    const job = new JobDouble();
    job.maxBodyBytes = 4;
    server = await start(job);
    const answer = await raw(
      server.port,
      [
        "POST /v1/scans HTTP/1.1",
        "host: x",
        `authorization: Bearer ${TOKEN}`,
        "content-type: application/zip",
        `x-scan-caller: ${callerId("c")}`,
        "transfer-encoding: chunked",
        "",
        "5",
        "12345",
        "0",
        "",
        "",
      ].join("\r\n"),
    );
    expect(answer).toContain('"code":"body_too_large"');
    expect(job.requests).toHaveLength(0);
  });

  it("closes a connection over the connection limit", async () => {
    server = await start(undefined, {
      SCAN_WORKER_MAX_RUNNING: "1",
      SCAN_WORKER_MAX_WAITING: "0",
      SCAN_WORKER_MAX_CONNECTIONS: "2",
    });
    const idle = [connect(server.port), connect(server.port)];
    try {
      await Promise.all(
        idle.map(
          (socket) => new Promise((done) => socket.once("connect", done)),
        ),
      );
      const answer = await raw(
        server.port,
        "GET /health HTTP/1.1\r\nhost: x\r\n\r\n",
      );
      expect(answer).toBe("");
    } finally {
      for (const socket of idle) socket.destroy();
    }
  });

  it("refuses headers over the size limit", async () => {
    server = await start(undefined, { SCAN_WORKER_MAX_HEADER_BYTES: "1024" });
    const answer = await raw(
      server.port,
      `GET /health HTTP/1.1\r\nhost: x\r\nx-long: ${"a".repeat(2_000)}\r\n\r\n`,
    );
    expect(answer).toMatch(/^HTTP\/1\.1 431 /);
  });

  it("closes a connection whose headers do not finish", async () => {
    server = await start(undefined, { SCAN_WORKER_HEADERS_TIMEOUT_MS: "200" });
    const answer = await raw(server.port, "GET /health HTTP/1.1\r\n");
    expect(answer).toMatch(/^HTTP\/1\.1 408 /);
  });

  it("stops running and waiting jobs when closed", async () => {
    const { job, running } = await busy();
    const waiting = scan({ caller: "w" });
    expect(await waiting.next()).toEqual({ type: "queued" });
    const closed = server.close();
    const gone = { type: "error", code: "shutting_down" };
    expect(await waiting.next()).toEqual(gone);
    expect(await running[0]!.next()).toEqual(gone);
    await closed;
    expect(job.requests.every((one) => one.signal.aborted)).toBe(true);
  });
});
