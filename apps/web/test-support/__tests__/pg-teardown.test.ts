// @vitest-environment node
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import setup from "../pg-global-setup";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

// GUARD: the server must not be stopped while a connection of the setup or the
// teardown is still open. `pool.end()` resolves before the connection has closed, so a
// server stopped right after it could terminate that connection, and the
// unhandled error failed a run in which every test had passed. Holding the
// goodbye back makes that order certain.
describe("the Postgres teardown", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function start() {
    // Always an embedded server of this test's own, never an external one.
    vi.stubEnv("PLATFORM_TEST_PG_URL", "");
    const provided = new Map<string, unknown>();
    const teardown = await setup({
      provide: (key, value) => void provided.set(key, value),
    });
    return provided.get("pgHomeUrl") ? teardown : null;
  }

  it("stops the server only after its connections have closed", async (ctx) => {
    const end = pg.Connection.prototype.end;
    const held = vi
      .spyOn(pg.Connection.prototype, "end")
      .mockImplementation(function (this: pg.Connection) {
        setTimeout(() => end.call(this), 100);
      });

    const uncaught: unknown[] = [];
    const record = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", record);
    try {
      const teardown = await start();
      if (!teardown) return ctx.skip();
      await teardown();
      // Time for a held goodbye, or the server's error, to arrive.
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      process.off("uncaughtException", record);
    }
    expect(held).toHaveBeenCalled();
    expect(uncaught).toEqual([]);
  }, 60_000);

  it.for(["the drop", "removing the directory", "a server that is silent"])(
    "marks the run as failed when %s fails",
    { timeout: 60_000 },
    async (failing, ctx) => {
      const teardown = await start();
      if (!teardown) return ctx.skip();
      const silent = createServer().listen(0, "127.0.0.1");
      await once(silent, "listening");
      if (failing === "the drop") {
        vi.spyOn(pg.Client.prototype, "query").mockRejectedValueOnce(
          new Error("failed") as never,
        );
      } else if (failing === "removing the directory") {
        vi.mocked(rm).mockRejectedValueOnce(new Error("failed"));
      } else {
        const { port } = silent.address() as AddressInfo;
        // `pg`'s types leave `connect` out.
        const proto = pg.Connection.prototype as unknown as {
          connect(port: number, host: string): void;
        };
        const { connect } = proto;
        vi.spyOn(proto, "connect").mockImplementationOnce(function (
          this: typeof proto,
        ) {
          connect.call(this, port, "127.0.0.1");
        });
      }

      const before = process.exitCode;
      try {
        await expect(teardown()).rejects.toThrow(/failed|timeout/);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = before;
        silent.close();
        const [left, options] = vi.mocked(rm).mock.lastCall ?? [];
        if (left) await rm(left, options);
      }
    },
  );
});
