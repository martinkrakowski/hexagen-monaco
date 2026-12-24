// @vitest-environment node
/**
 * A key saved or removed while an answer is streaming, on both databases, with
 * a server on this machine standing in for the provider.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AesGcmEncryptionAdapter,
  ConsoleAuditLogAdapter,
  EncryptApiKeyUseCase,
  FetchProviderProxyAdapter,
  ProxyRequestUseCase,
  RevokeKeyUseCase,
  type AuditLogPort,
} from "@hexagen/byok";
import {
  BACKENDS,
  openByokBackend,
  type ByokBackend,
} from "../../test-support/byok-backends";

const FIRST = "sk-MARKER0first0key00000000000";
const SECOND = "sk-MARKER0second0key0000000000";
const user = "user-race";
const secret = (byte: number) => Buffer.alloc(32, byte).toString("base64");

const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

describe.each(BACKENDS)("own-key stream races (%s)", (kind) => {
  let backend: ByokBackend;
  let server: http.Server;
  let url: string;
  const auths: string[] = [];
  let open: http.ServerResponse[] = [];
  const events: string[] = [];
  const logs: unknown[] = [];

  const audit: AuditLogPort = {
    record: async (event) => {
      events.push(event.eventType);
      return new ConsoleAuditLogAdapter().record(event);
    },
  };

  const useCases = (
    env: Record<string, string> = { SERVER_ENCRYPTION_SECRET: secret(1) },
  ) => {
    const encryption = new AesGcmEncryptionAdapter(env as NodeJS.ProcessEnv);
    const keys = backend.store.keys;
    return {
      save: (rawKey: string) =>
        new EncryptApiKeyUseCase(encryption, keys, audit).execute({
          userId: user,
          provider: "openai",
          apiKey: rawKey,
        }),
      remove: () =>
        new RevokeKeyUseCase(keys, audit).execute({
          userId: user,
          provider: "openai",
          revokedBy: user,
        }),
      ask: () =>
        new ProxyRequestUseCase(
          encryption,
          keys,
          new FetchProviderProxyAdapter({ baseUrls: { openai: url } }),
          audit,
        ).streamExecute({ userId: user, provider: "openai", payload: {} }),
    };
  };

  /** Starts an answer and reads its first event. */
  async function running(ask: ReturnType<typeof useCases>["ask"]) {
    const result = await ask();
    if (!result.success) throw new Error(result.error.kind);
    const reader = result.value.stream.getReader();
    await reader.read();
    return async () => {
      open.shift()!.end(`${chunk("b")}data: [DONE]\n\n`);
      let rest = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return rest;
        rest += new TextDecoder().decode(value);
      }
    };
  }
  const REST =
    'data: {"type":"chunk","content":"b"}\n\ndata: {"type":"done"}\n\n';

  beforeEach(async () => {
    backend = await openByokBackend(kind, { pgMax: 4 });
    auths.length = events.length = logs.length = 0;
    open = [];
    server = http.createServer((req, res) => {
      auths.push(req.headers.authorization ?? "");
      res.writeHead(200);
      res.write(chunk("a"));
      open.push(res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        logs.push(...args);
      });
    }
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    // No log line or audit event holds a key.
    expect(JSON.stringify(logs)).not.toContain("MARKER");
    vi.restoreAllMocks();
    await backend.close();
  });

  it("a save during a stream leaves it running and serves the next call", async () => {
    const { save, ask } = useCases();
    await save(FIRST);
    const finish = await running(ask);
    expect((await save(SECOND)).success).toBe(true);
    expect(await finish()).toBe(REST);
    await running(ask);
    expect(auths).toEqual([`Bearer ${FIRST}`, `Bearer ${SECOND}`]);
  });

  it("a remove during a stream lets it finish, then there is no key", async () => {
    const { save, remove, ask } = useCases();
    await save(FIRST);
    const finish = await running(ask);
    expect((await remove()).success).toBe(true);
    expect(await finish()).toBe(REST);
    expect(await ask()).toMatchObject({
      success: false,
      error: { kind: "key_not_found" },
    });
    expect(auths).toHaveLength(1);
  });

  it("a key replaced before it is stored again is left as it is", async () => {
    await useCases().save(FIRST);
    const rotated = useCases({
      SERVER_ENCRYPTION_SECRET: secret(2),
      SERVER_ENCRYPTION_KEY_VERSION: "2",
      SERVER_ENCRYPTION_SECRET_PREVIOUS: secret(1),
      SERVER_ENCRYPTION_KEY_VERSION_PREVIOUS: "1",
    });
    const keys = backend.store.keys;
    const replace = keys.replaceEncryptedValue.bind(keys);
    const written: unknown[] = [];
    vi.spyOn(keys, "replaceEncryptedValue").mockImplementation(
      async (...args) => {
        await rotated.save(SECOND);
        const result = await replace(...args);
        written.push(result);
        return result;
      },
    );
    await running(rotated.ask);
    expect(written).toEqual([{ success: true, value: false }]);
    expect(events.length).toBeGreaterThan(0);
    expect(events).not.toContain("byok.key_rotated");
  });
});
