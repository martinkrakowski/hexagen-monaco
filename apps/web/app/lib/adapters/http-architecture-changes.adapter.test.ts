import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import {
  decideArchitectureChange,
  proposeArchitectureChange,
  type ProposeOutcome,
} from "./http-architecture-changes.adapter";

const TARGET = { projectId: "p1", tenantId: null };

const json = (status: number, body: unknown, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });

/** A stream that arrives in the given pieces. */
const stream = (...pieces: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) {
          controller.enqueue(new TextEncoder().encode(piece));
        }
        controller.close();
      },
    }),
  );

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function answer(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const propose = () =>
  proposeArchitectureChange(
    TARGET,
    "add billing",
    new AbortController().signal,
  );

const failed = (code: string) => ({ kind: "failed", code });

const PROPOSAL = {
  changeId: "c1",
  explanation: "Adds billing.",
  changes: [],
  removesManyContexts: false,
  expiresAt: 5,
};

afterEach(() => vi.unstubAllGlobals());

describe("architecture change client", () => {
  it("reads a proposal from a split stream and skips heartbeats", async () => {
    const text = frame("proposal", PROPOSAL);
    const fetch = answer(
      stream(
        frame("started", {}),
        ": heartbeat\n\n",
        text.slice(0, 20),
        text.slice(20),
      ),
    );
    assert.deepEqual(await propose(), {
      kind: "proposal",
      proposal: PROPOSAL,
    } satisfies ProposeOutcome);
    const [url, init] = fetch.mock.calls[0]!;
    assert.equal(url, "/api/projects/p1/changes");
    assert.equal(init!.method, "POST");
    assert.equal(init!.body, JSON.stringify({ intent: "add billing" }));
  });

  it("addresses an organisation's project under its tenant", async () => {
    const fetch = answer(stream(frame("question", { question: "Which?" })));
    const outcome = await proposeArchitectureChange(
      { projectId: "p1", tenantId: "org 1" },
      "x",
      new AbortController().signal,
    );
    assert.deepEqual(outcome, { kind: "question", question: "Which?" });
    assert.equal(
      fetch.mock.calls[0]![0],
      "/api/tenants/org%201/projects/p1/changes",
    );
  });

  it.each([
    "not_understood",
    "invalid_answer",
    "model_unavailable",
    "cancelled",
    "too_large",
    "invalid_project",
    "internal_error",
    "timed_out",
  ])("keeps the stream code %s", async (code) => {
    answer(stream(frame("failed", { code })));
    assert.deepEqual(await propose(), failed(code));
  });

  it.each([
    ["an unknown code", stream(frame("failed", { code: "new" })), "unknown"],
    ["a broken result", stream("event: proposal\ndata: {\n\n"), "unknown"],
    ["no result", stream(frame("started", {})), "no_answer"],
  ])("reports %s", async (_, response, code) => {
    answer(response);
    assert.deepEqual(await propose(), failed(code));
  });

  it.each([
    [404, { error: "not_found" }, "not_available"],
    [403, { error: "forbidden" }, "forbidden"],
    [401, { error: "unauthorized" }, "signed_out"],
    [429, { error: "rate_limited" }, "rate_limited"],
    [429, { success: false, kind: "chat" }, "daily_limit"],
    [503, { success: false }, "limit_unavailable"],
    [400, { error: "validation" }, "validation"],
    [409, { error: "brownfield_mode" }, "brownfield_mode"],
    [409, { error: "imported_project" }, "imported_project"],
    [409, { error: "project_changed" }, "project_changed"],
    [409, { error: "change_closed" }, "change_closed"],
    [409, { error: "Conflict" }, "unknown"],
    [500, { error: "persistence" }, "persistence"],
    [502, null, "unknown"],
  ])("maps status %i with %o to %s", async (status, body, code) => {
    answer(json(status, body));
    assert.deepEqual(await propose(), failed(code));
    answer(json(status, body));
    assert.deepEqual(
      await decideArchitectureChange(TARGET, "c1", "accept"),
      failed(code),
    );
  });

  it("tells a lost connection from a request that was stopped", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("down")));
    assert.deepEqual(await propose(), failed("network"));
    const abort = new AbortController();
    abort.abort();
    assert.deepEqual(
      await proposeArchitectureChange(TARGET, "x", abort.signal),
      failed("cancelled"),
    );
    assert.deepEqual(
      await decideArchitectureChange(TARGET, "c1", "undo"),
      failed("network"),
    );
  });

  it("answers an accept with the project and its version", async () => {
    const project = { id: "p1", name: "shop" };
    const fetch = answer(json(200, { project }, { ETag: 'W/"rev:4"' }));
    assert.deepEqual(await decideArchitectureChange(TARGET, "c1", "accept"), {
      kind: "done",
      project,
      rev: "rev:4",
    });
    assert.equal(fetch.mock.calls[0]![0], "/api/projects/p1/changes/c1/accept");
    assert.equal(fetch.mock.calls[0]![1]!.method, "POST");
  });

  it.each([
    ["a project with another id", { project: { id: "p2" } }],
    ["a project without an id", { project: { name: "shop" } }],
    ["a numeric id", { project: { id: 1 } }],
    ["a list as the project", { project: [{ id: "p1" }] }],
    ["no project", {}],
    ["a null body", null],
  ])("answers unknown to an accept with %s", async (_, body) => {
    answer(json(200, body, { ETag: '"rev:4"' }));
    assert.deepEqual(
      await decideArchitectureChange(TARGET, "c1", "accept"),
      failed("unknown"),
    );
  });

  it("answers unknown to a __proto__ key that holds the project id", async () => {
    answer(new Response('{"project":{"__proto__":{"id":"p1"}}}'));
    assert.deepEqual(
      await decideArchitectureChange(TARGET, "c1", "undo"),
      failed("unknown"),
    );
  });

  it("answers unknown to a body that is not JSON", async () => {
    answer(new Response("<html>"));
    assert.deepEqual(
      await decideArchitectureChange(TARGET, "c1", "accept"),
      failed("unknown"),
    );
  });

  it.each([
    ["no ETag", undefined],
    ["a malformed ETag", { ETag: '"4"' }],
  ])("answers a null version when there is %s", async (_, headers) => {
    const project = { id: "p1" };
    answer(json(200, { project }, headers));
    assert.deepEqual(await decideArchitectureChange(TARGET, "c1", "accept"), {
      kind: "done",
      project,
      rev: null,
    });
  });
});
