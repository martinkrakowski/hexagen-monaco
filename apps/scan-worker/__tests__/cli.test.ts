import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { main } from "../src/cli.js";
import { call, DIGEST } from "./support.js";

const folder = mkdtempSync(join(tmpdir(), "scan-worker-cli-"));
const digestFile = join(folder, "digest");
writeFileSync(digestFile, DIGEST);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("scan-worker", () => {
  it("run starts and answers not_ready to a scan", async () => {
    const said: string[] = [];
    const server = await main(
      ["run"],
      { SCAN_WORKER_PORT: "0", SCAN_WORKER_TOKEN_DIGEST_FILE: digestFile },
      (line) => said.push(line),
    );
    if (typeof server === "number") throw new Error(said.join());
    const one = call(server.port);
    expect((await one.response).statusCode).toBe(503);
    expect(await one.next()).toEqual({ code: "not_ready" });
    await server.close();
    expect(said.join()).not.toContain(DIGEST);
  });

  it.each([
    ["no command", [], {}, 2],
    ["an unknown command", ["fetch"], {}, 2],
    ["no digest file", ["run"], {}, 1],
    [
      "an invalid setting",
      ["run"],
      { SCAN_WORKER_PORT: "x", SCAN_WORKER_TOKEN_DIGEST_FILE: digestFile },
      1,
    ],
  ])("does not start with %s", async (_name, args, env, code) => {
    const said: string[] = [];
    expect(await main(args, env, (line) => said.push(line))).toBe(code);
    expect(said).toHaveLength(1);
  });
});
