import { spawn } from "node:child_process";
import type { Readable } from "node:stream";

export type ExecFileAsyncFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    timeout: number;
    maxBuffer: number;
    env: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExecFailure extends Error {
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  code?: number | string;
  killed?: boolean;
}

/** How long the streams may stay open after a stop before they are given up. */
const CLOSE_GRACE_MS = 5_000;

/**
 * Like `promisify(execFile)`, without a shell, but the command leads a process
 * group of its own, so that a stop also ends what the command started. A stop
 * is SIGKILL, and the promise settles at the latest a grace period after it.
 */
export const runInProcessGroup: ExecFileAsyncFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    const { cwd, env, timeout, maxBuffer } = options;
    const child = spawn(file, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stopped: "timeout" | "output" | null = null;
    let grace: NodeJS.Timeout | undefined;

    const signalGroup = () => {
      const pid = child.pid ?? 0;
      if (!Number.isInteger(pid) || pid <= 1) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-pid, "SIGKILL");
      } catch {
        // ESRCH, or EPERM on macOS for an ended group that is not collected
        // yet: there is nothing left to end.
      }
    };

    const stop = (reason: "timeout" | "output") => {
      if (stopped !== null) return;
      stopped = reason;
      // Until Node has seen the exit, the number cannot name another process.
      if (child.exitCode === null && child.signalCode === null) signalGroup();
      // Something outside the group, or left after the exit, may hold a pipe.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, CLOSE_GRACE_MS);
    };

    // Bytes are kept and decoded once, so no character is split.
    const collect = (stream: Readable | null) => {
      const chunks: Buffer[] = [];
      let length = 0;
      stream?.on("data", (chunk: Buffer) => {
        // After a stop nothing more is stored, but the stream is still drained.
        if (stopped !== null) return;
        chunks.push(chunk.subarray(0, maxBuffer - length));
        length += chunk.length;
        if (length > maxBuffer) stop("output");
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };

    const timer = setTimeout(() => stop("timeout"), timeout);

    const fail = (fields: Partial<ExecFailure>) => {
      reject(Object.assign(new Error(`Command failed: ${file}`), fields));
    };

    const finish = (code: number | null) => {
      clearTimeout(timer);
      clearTimeout(grace);
      const output = { stdout: stdout(), stderr: stderr() };
      if (code === 0 && stopped !== "output") return resolve(output);
      fail({
        ...output,
        code:
          stopped === "output"
            ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            : (code ?? undefined),
        killed: stopped === "timeout",
      });
    };

    // A start that fails ends here: the child may be left without streams.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid !== undefined) return;
      clearTimeout(timer);
      fail({ code: error.code, stdout: "", stderr: "", cause: error });
    });
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);

    child.on("exit", (_code, signal) => {
      // A signal that is not ours (for lack of memory, say) leaves what the
      // command started running. The exit is collected by now, so the number
      // is only presumed to still be the group's. Does nothing on Windows.
      if (signal !== null && stopped === null) signalGroup();
    });
    // `close`, not `exit`: it also says that nothing holds the pipes any more.
    child.on("close", finish);
  });
