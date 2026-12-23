import { describe, expect, it } from "vitest";
import { readCappedBody } from "../capped-body";

function request(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
): Request {
  const pending = [...chunks];
  return new Request("http://localhost/", {
    method: "POST",
    headers,
    body: new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = pending.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("readCappedBody", () => {
  it("accepts exactly the ceiling and refuses one byte more", async () => {
    expect(await readCappedBody(request([bytes("abcd")]), 4)).toEqual({
      kind: "ok",
      text: "abcd",
    });
    expect(await readCappedBody(request([bytes("abcde")]), 4)).toEqual({
      kind: "too-large",
    });
  });

  it("counts across chunks, whatever length was declared", async () => {
    const body = request([bytes("abc"), bytes("de")], {
      "Content-Length": "2",
    });
    expect(await readCappedBody(body, 4)).toEqual({ kind: "too-large" });
  });

  it("refuses a declared length over the ceiling and one that is no number", async () => {
    const declared = (value: string) =>
      readCappedBody(request([bytes("a")], { "Content-Length": value }), 4);
    expect(await declared("5")).toEqual({ kind: "too-large" });
    expect(await declared("4")).toEqual({ kind: "ok", text: "a" });
    expect(await declared("-1")).toEqual({ kind: "unreadable" });
    expect(await declared("1e9")).toEqual({ kind: "unreadable" });
  });

  it("joins a character split over two chunks and drops a byte order mark", async () => {
    const [first, ...rest] = bytes("界");
    const body = request([
      new Uint8Array([0xef, 0xbb, 0xbf, first]),
      new Uint8Array(rest),
    ]);
    expect(await readCappedBody(body, 10)).toEqual({ kind: "ok", text: "界" });
  });

  it("keeps no reference to the chunks it was given", async () => {
    // One byte array, filled again for every chunk: only a reader that copies
    // each chunk when it arrives gets the text right.
    const text = "abcdefghij".repeat(10_000);
    const shared = new Uint8Array(1);
    let next = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (next === text.length) return controller.close();
          shared[0] = text.charCodeAt(next);
          next += 1;
          controller.enqueue(shared);
        },
      },
      { highWaterMark: 0 },
    );
    const result = await readCappedBody(
      new Request("http://localhost/", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
      text.length,
    );
    expect(result).toEqual({ kind: "ok", text });
  });

  it("reads a request without a body as empty text", async () => {
    expect(
      await readCappedBody(
        new Request("http://localhost/", { method: "POST" }),
        4,
      ),
    ).toEqual({ kind: "ok", text: "" });
  });
});
