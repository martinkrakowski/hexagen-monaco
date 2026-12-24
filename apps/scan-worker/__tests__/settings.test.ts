import { describe, expect, it } from "vitest";

import { parseSettings } from "../src/settings.js";

const digest = Buffer.alloc(32);

describe("settings", () => {
  it("has the defaults", () => {
    expect(parseSettings({}, digest)).toMatchObject({
      host: "127.0.0.1",
      port: 8080,
      maxRunning: 2,
      maxWaiting: 8,
      maxPerCaller: 2,
      maxWaitMs: 60_000,
    });
  });

  it("reads each value", () => {
    const settings = parseSettings(
      { SCAN_WORKER_HOST: "0.0.0.0", SCAN_WORKER_MAX_RUNNING: "3" },
      digest,
    );
    expect(settings).toMatchObject({ host: "0.0.0.0", maxRunning: 3 });
  });

  it.each([
    ["SCAN_WORKER_HOST", ""],
    ["SCAN_WORKER_HOST", "example.test"],
    ["SCAN_WORKER_PORT", "65536"],
    ["SCAN_WORKER_PORT", ""],
    ["SCAN_WORKER_MAX_RUNNING", "0"],
    ["SCAN_WORKER_MAX_WAITING", "-1"],
    ["SCAN_WORKER_MAX_PER_CALLER", "two"],
    ["SCAN_WORKER_MAX_WAIT_MS", "1.5"],
    ["SCAN_WORKER_HEADERS_TIMEOUT_MS", "0"],
    ["SCAN_WORKER_REQUEST_TIMEOUT_MS", "60000"],
    ["SCAN_WORKER_BODY_TIMEOUT_MS", " 5"],
    ["SCAN_WORKER_MAX_CONNECTIONS", "5"],
    ["SCAN_WORKER_MAX_HEADER_BYTES", "1e4"],
    ["SCAN_WORKER_HEARTBEAT_MS", "0"],
    ["SCAN_WORKER_SHUTDOWN_MS", "999999999"],
  ])("refuses %s=%j", (name, value) => {
    expect(() => parseSettings({ [name]: value }, digest)).toThrow(name);
  });
});
