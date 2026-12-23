import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import {
  HttpOwnerDocumentAdapter,
  MAX_PAYLOAD_LENGTH,
} from "./http-owner-document.adapter";
import { FakeOwnerDocumentsServer } from "../../../test-support/fake-owner-documents-server";

const URL_OF_DOC = "/api/tenants/owner%2F1/documents/governance/a%3Ab";

function answering(response: () => Response) {
  const fetchImpl = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => response(),
  );
  return {
    fetchImpl,
    documents: new HttpOwnerDocumentAdapter("governance", fetchImpl),
  };
}

describe("HttpOwnerDocumentAdapter", () => {
  it("reads the document of its own kind and hands over the payload and the revision", async () => {
    const { documents, fetchImpl } = answering(
      () =>
        new Response(JSON.stringify({ payload: [1, 2], updatedAt: 7 }), {
          status: 200,
          headers: { ETag: '"rev:3"' },
        }),
    );

    const result = await documents.read("owner/1", "a:b");

    assert.deepEqual(result, {
      ok: true,
      payload: [1, 2],
      rev: 3,
      updatedAt: 7,
    });
    assert.equal(fetchImpl.mock.calls[0]?.[0], URL_OF_DOC);
  });

  it("writes and deletes under the same address, each with its precondition", async () => {
    const { documents, fetchImpl } = answering(
      () => new Response(null, { status: 204, headers: { ETag: '"rev:4"' } }),
    );

    const written = await documents.write("owner/1", "a:b", { x: 1 }, "p", {
      ifMatch: 3,
    });
    const deleted = await documents.delete("owner/1", "a:b", 4);

    assert.deepEqual(written, { ok: true, rev: 4 });
    assert.deepEqual(deleted, { ok: true, deleted: true });
    const [put, del] = fetchImpl.mock.calls;
    assert.equal(put?.[0], URL_OF_DOC);
    assert.equal(put?.[1]?.method, "PUT");
    assert.equal(new Headers(put?.[1]?.headers).get("If-Match"), '"rev:3"');
    assert.equal(
      put?.[1]?.body,
      JSON.stringify({ payload: { x: 1 }, projectId: "p" }),
    );
    assert.equal(del?.[0], URL_OF_DOC);
    assert.equal(del?.[1]?.method, "DELETE");
    assert.equal(new Headers(del?.[1]?.headers).get("If-Match"), '"rev:4"');
  });
});

describe("HttpOwnerDocumentAdapter.list", () => {
  const row = {
    kind: "governance",
    id: "a:b",
    projectId: "p1",
    rev: 4,
    updatedAt: 1,
  };

  it("lists ids and revisions of its own kind for one project", async () => {
    const { documents, fetchImpl } = answering(() =>
      Response.json({ documents: [row, { ...row, id: "c", rev: 0 }] }),
    );

    assert.deepEqual(await documents.list("owner/1", "p1"), {
      ok: true,
      documents: [
        { id: "a:b", rev: 4 },
        { id: "c", rev: 0 },
      ],
    });
    assert.equal(
      fetchImpl.mock.calls[0]?.[0],
      "/api/tenants/owner%2F1/documents?kind=governance&projectId=p1",
    );
  });

  it.each([
    ["no object", []],
    ["no list", { documents: { length: 0 } }],
    ["another project", { documents: [{ ...row, projectId: "p2" }] }],
    ["another kind", { documents: [{ ...row, kind: "workspace" }] }],
    ["an id outside the pattern", { documents: [{ ...row, id: "a/b" }] }],
    ["a revision as text", { documents: [{ ...row, rev: "4" }] }],
    ["a negative revision", { documents: [row, { ...row, rev: -1 }] }],
  ])("refuses an answer with %s as a whole", async (_name, body) => {
    const { documents } = answering(() => Response.json(body));
    const result = await documents.list("owner/1", "p1");
    assert.equal(result.ok, false);
  });

  it.each([
    [401, "unauthenticated"],
    [403, "unauthenticated"],
    [500, "error"],
  ])("answers a %i with %s", async (status, reason) => {
    const { documents } = answering(() => new Response(null, { status }));
    const result = await documents.list("owner/1", "p1");
    assert.ok(!result.ok);
    assert.equal(result.reason, reason);
  });
});

describe("HttpOwnerDocumentAdapter against the document routes", () => {
  it("lists what it created for the project and deletes it by the listed revision", async () => {
    const server = new FakeOwnerDocumentsServer("governance");
    const documents = new HttpOwnerDocumentAdapter("governance", server.fetch);
    await documents.write("u", "a", { x: 1 }, "p1", { createOnly: true });
    await documents.write("u", "b", { x: 2 }, "p2", { createOnly: true });

    const listed = await documents.list("u", "p1");
    assert.deepEqual(listed, { ok: true, documents: [{ id: "a", rev: 1 }] });

    const stale = await documents.delete("u", "a", 9);
    assert.ok(!stale.ok && stale.reason === "conflict");
    assert.ok((await documents.delete("u", "a", 1)).ok);
    assert.deepEqual([...server.docs.keys()], ["u/b"]);
  });
});

describe("HttpOwnerDocumentAdapter with bounded bodies", () => {
  const readBounded = (payload: unknown) =>
    new HttpOwnerDocumentAdapter(
      "governance",
      async () => Response.json({ payload }, { headers: { ETag: '"rev:1"' } }),
      undefined,
      true,
    ).read("owner/1", "a");

  it.each([
    ["one character over the payload limit", MAX_PAYLOAD_LENGTH - 1],
    ["longer than any answer can be", MAX_PAYLOAD_LENGTH * 4],
  ])("refuses a document %s", async (_name, length) => {
    const result = await readBounded("x".repeat(length));

    assert.ok(!result.ok);
    assert.equal(result.reason, "error");
    assert.match(result.message, /too large/);
  });

  it("reads a document at the payload limit, and refuses one without a payload", async () => {
    // Two characters are the quotes of the JSON text.
    const longest = "x".repeat(MAX_PAYLOAD_LENGTH - 2);
    const result = await readBounded(longest);
    assert.ok(result.ok && result.payload === longest);
    assert.equal((await readBounded(undefined)).ok, false);
  });
});
