import { isIP } from "node:net";

/**
 * Queue and server numbers. The scan limits are not settings: a scan must give
 * the same result here as anywhere else.
 */
export interface Settings {
  tokenDigest: Buffer;
  host: string;
  port: number;
  maxRunning: number;
  maxWaiting: number;
  maxPerCaller: number;
  maxWaitMs: number;
  headersTimeoutMs: number;
  requestTimeoutMs: number;
  bodyTimeoutMs: number;
  maxConnections: number;
  maxHeaderBytes: number;
  heartbeatMs: number;
  shutdownMs: number;
}

export type Env = Readonly<Record<string, string | undefined>>;

const PREFIX = "SCAN_WORKER_";

export function parseSettings(env: Env, tokenDigest: Buffer): Settings {
  const invalid = (name: string) =>
    new Error(`invalid value for ${PREFIX}${name}`);
  const whole = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[PREFIX + name];
    if (raw === undefined) return fallback;
    const value = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (!(value >= min && value <= max)) throw invalid(name);
    return value;
  };
  const host = env[`${PREFIX}HOST`] ?? "127.0.0.1";
  if (isIP(host) === 0) throw invalid("HOST");

  const settings: Settings = {
    tokenDigest,
    host,
    port: whole("PORT", 8080, 0, 65_535),
    maxRunning: whole("MAX_RUNNING", 2, 1, 64),
    maxWaiting: whole("MAX_WAITING", 8, 0, 1_000),
    maxPerCaller: whole("MAX_PER_CALLER", 2, 1, 1_000),
    maxWaitMs: whole("MAX_WAIT_MS", 60_000, 1, 600_000),
    headersTimeoutMs: whole("HEADERS_TIMEOUT_MS", 10_000, 100, 600_000),
    requestTimeoutMs: whole("REQUEST_TIMEOUT_MS", 120_000, 100, 3_600_000),
    bodyTimeoutMs: whole("BODY_TIMEOUT_MS", 30_000, 100, 600_000),
    maxConnections: whole("MAX_CONNECTIONS", 64, 1, 10_000),
    maxHeaderBytes: whole("MAX_HEADER_BYTES", 8_192, 1_024, 65_536),
    heartbeatMs: whole("HEARTBEAT_MS", 5_000, 10, 60_000),
    shutdownMs: whole("SHUTDOWN_MS", 10_000, 1, 600_000),
  };
  // Node's request timeout covers the whole body, which is not read while the
  // job waits.
  if (
    settings.requestTimeoutMs <= settings.maxWaitMs + settings.bodyTimeoutMs ||
    settings.requestTimeoutMs < settings.headersTimeoutMs
  ) {
    throw invalid("REQUEST_TIMEOUT_MS");
  }
  // Room for every job and at least one health check.
  if (settings.maxConnections <= settings.maxRunning + settings.maxWaiting) {
    throw invalid("MAX_CONNECTIONS");
  }
  return settings;
}
