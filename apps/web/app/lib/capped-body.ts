type CappedRefusal = { kind: "too-large" } | { kind: "unreadable" };

/** `bytes` is null for a request without a body stream. */
export type CappedBytes =
  | { kind: "ok"; bytes: Buffer<ArrayBuffer> | null }
  | CappedRefusal;

export type CappedBody = { kind: "ok"; text: string } | CappedRefusal;

const FIRST_BUFFER_BYTES = 64 * 1024;

/**
 * Read a request body with a hard byte ceiling, checked against the declared
 * `Content-Length` and against the bytes as they arrive. A stream that errors
 * mid-read is `unreadable` instead of rejecting out of the handler.
 */
export async function readCappedBytes(
  request: Request,
  maxBytes: number,
): Promise<CappedBytes> {
  const declared = request.headers.get("content-length")?.trim();
  if (declared !== undefined) {
    if (!/^\d+$/.test(declared)) return { kind: "unreadable" };
    if (Number(declared) > maxBytes) return { kind: "too-large" };
  }

  const reader = request.body?.getReader();
  if (!reader) return { kind: "ok", bytes: null };

  // Copied on arrival into one buffer that grows: a kept chunk would cost far
  // more than its bytes when the body comes in very small ones.
  let body = Buffer.alloc(Math.min(FIRST_BUFFER_BYTES, maxBytes));
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return { kind: "unreadable" };
    }
    if (chunk.done) break;
    const start = total;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { kind: "too-large" };
    }
    if (total > body.length) {
      const larger = Buffer.alloc(
        Math.min(Math.max(total, body.length * 2), maxBytes),
      );
      body.copy(larger, 0, 0, start);
      body = larger;
    }
    body.set(chunk.value, start);
  }
  return { kind: "ok", bytes: body.subarray(0, total) };
}

/** {@link readCappedBytes}, decoded as text. */
export async function readCappedBody(
  request: Request,
  maxBytes: number,
): Promise<CappedBody> {
  const body = await readCappedBytes(request, maxBytes);
  if (body.kind !== "ok") return body;
  // TextDecoder, like `request.json()`, drops a leading byte order mark.
  const text = body.bytes ? new TextDecoder().decode(body.bytes) : "";
  return { kind: "ok", text };
}

/**
 * Read a multipart form with the same ceiling on the whole body. The form is
 * parsed only after the body is known to fit.
 */
export async function readCappedForm(
  request: Request,
  maxBytes: number,
): Promise<
  { kind: "ok"; form: FormData } | CappedRefusal | { kind: "not-a-form" }
> {
  const body = await readCappedBytes(request, maxBytes);
  if (body.kind !== "ok") return body;
  try {
    // Without a stream there is nothing left to count.
    const form = await (body.bytes === null
      ? request.formData()
      : new Response(body.bytes, {
          headers: {
            "content-type": request.headers.get("content-type") ?? "",
          },
        }).formData());
    return { kind: "ok", form };
  } catch {
    return { kind: "not-a-form" };
  }
}
