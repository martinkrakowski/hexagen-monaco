import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import {
  RETRY_AFTER_SECONDS,
  type ErrorCode,
  type RefusalCode,
  type ScanFrame,
} from "./frames.js";
import type { ScanJob } from "./job.js";
import { ScanQueue, type Clock, type Place } from "./queue.js";
import type { Settings } from "./settings.js";
import { bearerMatches } from "./token.js";

export interface ScanServer {
  port: number;
  /** Stops taking requests, turns waiting jobs away and stops running ones. */
  close(): Promise<void>;
}

export interface ServerOptions {
  settings: Settings;
  /** Without one every scan is answered `not_ready`. */
  job: ScanJob | undefined;
}

const CALLER_ID = /^[A-Za-z0-9_-]{16,128}$/;
const SHUTDOWN = "shutdown";

const timers: Clock = {
  after(ms, fire) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

/** Every answer closes its connection, so no unread body is waited for. */
function answer(
  res: ServerResponse,
  status: number,
  body: object,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close",
    ...headers,
  });
  res.end(`${JSON.stringify(body)}\n`);
}

function refuse(res: ServerResponse, status: number, code: RefusalCode): void {
  const retry: Record<string, string> =
    status === 429 ? { "retry-after": String(RETRY_AFTER_SECONDS) } : {};
  answer(res, status, { code }, retry);
}

function send(res: ServerResponse, frame: ScanFrame): void {
  if (!res.writableEnded && !res.destroyed) {
    res.write(`${JSON.stringify(frame)}\n`);
  }
}

/** The body, the reason it was cut, or `null` when the signal stopped it. */
function readBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Buffer | ErrorCode | null> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: Buffer | ErrorCode | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      req.off("data", take).off("end", end).pause();
      chunks.length = 0;
      resolve(result);
    };
    const take = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) finish("body_too_large");
      else chunks.push(chunk);
    };
    const end = () => finish(Buffer.concat(chunks));
    const stop = () => finish(null);
    const timer = setTimeout(() => finish("body_timeout"), timeoutMs);
    signal.addEventListener("abort", stop);
    req.on("data", take).on("end", end).resume();
  });
}

async function runScan(
  req: IncomingMessage,
  res: ServerResponse,
  job: ScanJob,
  place: Place,
  settings: Settings,
  stop: AbortController,
): Promise<void> {
  const stopped = () => stop.signal.reason === SHUTDOWN;
  const fail = (code: ErrorCode) => send(res, { type: "error", code });
  let heartbeat: NodeJS.Timeout | undefined;
  try {
    res.writeHead(200, {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store",
      connection: "close",
    });
    send(res, { type: place.queued ? "queued" : "started" });
    if (place.queued) {
      heartbeat = setInterval(
        () => send(res, { type: "queued" }),
        settings.heartbeatMs,
      );
    }
    const turn = await place.turn;
    clearInterval(heartbeat);
    if (turn === "left") return;
    if (turn === "expired") return void fail("queue_wait_expired");
    if (turn === "closed") return void fail("shutting_down");
    if (place.queued) send(res, { type: "started" });

    const body = await readBody(
      req,
      job.maxBodyBytes,
      settings.bodyTimeoutMs,
      stop.signal,
    );
    if (body === null) {
      if (stopped()) fail("shutting_down");
    } else if (typeof body === "string") {
      fail(body);
    } else {
      const result = await job.run({ archive: body, signal: stop.signal });
      if (stopped()) fail("shutting_down");
      else send(res, { type: "done", result });
    }
  } catch {
    // The reason can name server folders, so only a code leaves.
    fail(stopped() ? "shutting_down" : "scan_failed");
  } finally {
    clearInterval(heartbeat);
    // Only now: a stopped job keeps its place until its work has ended.
    place.leave();
    res.end();
  }
}

export async function startServer({
  settings,
  job,
}: ServerOptions): Promise<ScanServer> {
  const queue = new ScanQueue(settings, timers);
  const active = new Map<AbortController, Promise<void>>();

  function handle(req: IncomingMessage, res: ServerResponse): void {
    req.on("error", () => {});
    res.on("error", () => {});
    if (req.method === "GET" && req.url === "/health") {
      return answer(res, 200, { status: "ok" });
    }
    if (req.method !== "POST" || req.url !== "/v1/scans") {
      return refuse(res, 404, "not_found");
    }
    if (!bearerMatches(req.headers.authorization, settings.tokenDigest)) {
      return refuse(res, 401, "unauthorized");
    }
    if (!job) return refuse(res, 503, "not_ready");
    if (req.headers["content-type"] !== "application/zip") {
      return refuse(res, 415, "bad_content_type");
    }
    const caller = req.headers["x-scan-caller"];
    if (typeof caller !== "string" || !CALLER_ID.test(caller)) {
      return refuse(res, 400, "bad_caller");
    }
    const wait = req.headers["x-scan-max-wait-seconds"];
    if (wait !== undefined && !/^[1-9]\d{0,5}$/.test(String(wait))) {
      return refuse(res, 400, "bad_wait");
    }
    if (Number(req.headers["content-length"] ?? 0) > job.maxBodyBytes) {
      return refuse(res, 413, "body_too_large");
    }
    const place = queue.enter(
      caller,
      wait === undefined ? undefined : Number(wait) * 1_000,
    );
    if (place === "shutting_down") return refuse(res, 503, place);
    if (typeof place === "string") return refuse(res, 429, place);

    const stop = new AbortController();
    let running = false;
    void place.turn.then((turn) => (running = turn === "started"));
    res.on("close", () => {
      stop.abort();
      // A running job frees its own place, once its work has ended.
      if (!running) place.leave();
    });
    const done = runScan(req, res, job, place, settings, stop);
    active.set(stop, done);
    void done.finally(() => active.delete(stop));
  }

  const server = createServer(
    {
      headersTimeout: settings.headersTimeoutMs,
      requestTimeout: settings.requestTimeoutMs,
      maxHeaderSize: settings.maxHeaderBytes,
      connectionsCheckingInterval: Math.min(1_000, settings.headersTimeoutMs),
    },
    handle,
  );
  server.maxConnections = settings.maxConnections;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.port, settings.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  let closing: Promise<void> | undefined;
  async function shutDown(): Promise<void> {
    const closed = new Promise<void>((resolve) =>
      server.close(() => resolve()),
    );
    queue.close();
    for (const stop of active.keys()) stop.abort(SHUTDOWN);
    server.closeIdleConnections();
    const limit = setTimeout(
      () => server.closeAllConnections(),
      settings.shutdownMs,
    );
    await closed;
    clearTimeout(limit);
  }

  return {
    port: (server.address() as AddressInfo).port,
    close: () => (closing ??= shutDown()),
  };
}
