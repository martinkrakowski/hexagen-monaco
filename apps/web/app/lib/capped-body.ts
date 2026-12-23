/**
 * Read a request body as text with a hard byte ceiling.
 *
 * `request.json()` buffers whatever arrives before any validation can run. This
 * refuses on the declared `Content-Length` when there is one, and counts the
 * bytes as they arrive in every case, because a chunked request declares no
 * length and a declared one may be wrong. Reading stops at the ceiling.
 *
 * A stream that errors mid-read (a client that disconnects) is reported as
 * `unreadable` instead of rejecting out of the handler.
 */
export type CappedBody =
  | { kind: "ok"; text: string }
  | { kind: "too-large" }
  | { kind: "unreadable" };

export async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<CappedBody> {
  const declared = request.headers.get("content-length")?.trim();
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) return { kind: "unreadable" };
    if (Number(declared) > maxBytes) return { kind: "too-large" };
  }

  const reader = request.body?.getReader();
  if (!reader) return { kind: "ok", text: "" };

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return { kind: "unreadable" };
    }
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { kind: "too-large" };
    }
    chunks.push(chunk.value);
  }
  // TextDecoder, like `request.json()`, drops a leading byte order mark.
  return { kind: "ok", text: new TextDecoder().decode(Buffer.concat(chunks)) };
}
