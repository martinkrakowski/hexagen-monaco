import { createHash } from "node:crypto";
import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { connect, type Socket } from "node:net";

import type { ScanJob, ScanJobRequest } from "../src/job.js";
import { startServer, type ScanServer } from "../src/server.js";
import { parseSettings, type Settings } from "../src/settings.js";

export const TOKEN = "test-token-0123456789";
export const DIGEST = createHash("sha256").update(TOKEN).digest("hex");
export const callerId = (name: string): string => name.padEnd(16, "0");

/** A job that stays running until the test finishes it. */
export class JobDouble implements ScanJob {
  maxBodyBytes = 8 * 1024 * 1024;
  readonly requests: ScanJobRequest[] = [];
  private readonly finishers: Array<() => void> = [];

  run(job: ScanJobRequest): Promise<unknown> {
    this.requests.push(job);
    return new Promise((resolve, reject) => {
      this.finishers.push(() => resolve({ bytes: job.archive.length }));
      job.signal.addEventListener("abort", () => reject(new Error("stopped")));
    });
  }

  finish(index: number): void {
    this.finishers[index]?.();
  }
}

export function testSettings(env: Record<string, string> = {}): Settings {
  return parseSettings(
    { SCAN_WORKER_PORT: "0", ...env },
    Buffer.from(DIGEST, "hex"),
  );
}

export function start(
  job: ScanJob | undefined,
  env?: Record<string, string>,
): Promise<ScanServer> {
  return startServer({ settings: testSettings(env), job });
}

export interface Call {
  client: ClientRequest;
  response: Promise<IncomingMessage>;
  /** Resolves with the next NDJSON frame (or whole error body). */
  next(): Promise<Record<string, unknown>>;
  send(body?: Buffer): void;
}

/** A scan request whose headers go out now and whose body goes when told. */
export function call(
  port: number,
  options: {
    caller?: string;
    headers?: Record<string, string>;
    length?: number;
    method?: string;
    path?: string;
  } = {},
): Call {
  const client = request({
    port,
    host: "127.0.0.1",
    method: options.method ?? "POST",
    path: options.path ?? "/v1/scans",
    agent: false,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/zip",
      "x-scan-caller": callerId(options.caller ?? "caller"),
      "content-length": String(options.length ?? 4),
      ...options.headers,
    },
  });
  client.on("error", () => {});
  client.flushHeaders();
  const lines: Array<Record<string, unknown>> = [];
  const waiting: Array<(line: Record<string, unknown>) => void> = [];
  const response = new Promise<IncomingMessage>((resolve) => {
    client.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("error", () => {});
      res.on("data", (chunk: string) => {
        const parts = (text + chunk).split("\n");
        text = parts.pop() ?? "";
        for (const part of parts) push(JSON.parse(part));
      });
      res.on("end", () => {
        if (text) push(JSON.parse(text));
      });
      resolve(res);
    });
  });
  function push(line: Record<string, unknown>): void {
    const take = waiting.shift();
    if (take) take(line);
    else lines.push(line);
  }
  return {
    client,
    response,
    next: () => {
      const line = lines.shift();
      return line
        ? Promise.resolve(line)
        : new Promise((resolve) => waiting.push(resolve));
    },
    send: (body = Buffer.from("zip!")) => {
      client.end(body);
    },
  };
}

/** Raw bytes on a socket, for what `http.request` will not send. */
export function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    let answer = "";
    const socket: Socket = connect(port, "127.0.0.1", () => socket.write(text));
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => (answer += chunk));
    socket.on("error", () => {});
    socket.on("close", () => resolve(answer));
  });
}

export async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
