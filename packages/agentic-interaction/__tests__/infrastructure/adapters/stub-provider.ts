// A model provider on loopback, and bodies that take no notice of a signal.

import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { vi } from "vitest";

export interface StubRequest {
  /** Resolves when the connection that carried the request closes. */
  closed: Promise<void>;
}

export interface StubProvider {
  url: string;
  requests: StubRequest[];
  /** Resolves once the `count`th request has arrived. */
  received(count: number): Promise<void>;
  stop(): Promise<void>;
}

/** `answer` may write as much or as little as it likes, and need not end. */
export async function startProvider(
  answer: (response: ServerResponse, index: number) => void = () => {},
): Promise<StubProvider> {
  const requests: StubRequest[] = [];
  const server = createServer((request, response) => {
    requests.push({
      closed: new Promise((resolve) => response.on("close", () => resolve())),
    });
    request.resume();
    request.on("end", () => answer(response, requests.length - 1));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    received: (count) =>
      vi.waitFor(() => {
        if (requests.length < count) throw new Error("not yet received");
      }),
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export const delta = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`;

export async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let round = 0; round < 5; round++) {
    await nextTurn();
    gc();
  }
}

/**
 * A `fetch` whose response body gives `text` and then nothing for ever,
 * whatever the signal does. `cancel` counts what the reader does about it.
 */
export function deafFetch(text?: string) {
  const cancel = vi.fn();
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (text) controller.enqueue(new TextEncoder().encode(text));
          },
          cancel,
        }),
      ),
  );
  return { fetch, cancel };
}
