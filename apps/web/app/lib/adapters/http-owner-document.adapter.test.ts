import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { HttpOwnerDocumentAdapter } from "./http-owner-document.adapter";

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
