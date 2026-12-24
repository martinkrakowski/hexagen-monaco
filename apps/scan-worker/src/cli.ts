#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { startServer, type ScanServer } from "./server.js";
import { parseSettings, type Env } from "./settings.js";
import { readTokenDigest } from "./token.js";

const USAGE = "usage: scan-worker run";

/** The running server, or the exit code when there is none. */
export async function main(
  args: readonly string[],
  env: Env,
  say: (line: string) => void,
): Promise<ScanServer | number> {
  if (args.length !== 1 || args[0] !== "run") {
    say(USAGE);
    return 2;
  }
  try {
    const digest = readTokenDigest(env.SCAN_WORKER_TOKEN_DIGEST_FILE);
    const settings = parseSettings(env, digest);
    // No job yet: every scan is answered `not_ready`.
    const server = await startServer({ settings, job: undefined });
    say(`scan-worker listening on ${settings.host} port ${server.port}`);
    return server;
  } catch (error) {
    say(`scan-worker did not start: ${(error as Error).message}`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const say = (line: string) => process.stderr.write(`${line}\n`);
  const started = await main(process.argv.slice(2), process.env, say);
  if (typeof started === "number") {
    process.exitCode = started;
  } else {
    const stop = () => void started.close().then(() => process.exit(0));
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
}
