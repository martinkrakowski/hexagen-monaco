import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ManifestRatificationPayload } from "../ManifestRatify/manifest-draft";
import { CSRF_ERROR_CODE } from "../../../lib/csrf";
import { ManifestBootstrap } from "./ManifestBootstrap";
import {
  BOOTSTRAP_CLIENT_TIMEOUT_MS,
  BOOTSTRAP_ENDPOINT,
  MANIFEST_FILE_PATH,
} from "./bootstrap-request";

// No jest-dom matchers, and React is not imported; see Report.test.tsx.

const harness = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock("@/lib/download-blob", () => ({ downloadBlob: harness.downloadBlob }));

const PAYLOAD: ManifestRatificationPayload = {
  system: "Acme Platform",
  scope: "acme",
  architecture: "modular-monolith",
  contexts: [
    {
      name: "orders",
      include: true,
      type: "core",
      description: "",
      dependsOn: [],
    },
  ],
};

const YAML = "system: Acme Platform\nscope: acme\n";

function created(): Response {
  return Response.json({
    files: [
      { path: MANIFEST_FILE_PATH, contents: YAML },
      { path: ".architecture/arch-lint-baseline.json", contents: "{}" },
    ],
  });
}

const fetchMock = vi.fn();

beforeEach(() => {
  harness.downloadBlob.mockReset();
  harness.downloadBlob.mockReturnValue({ success: true });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const createButton = () =>
  screen.getByRole("button", { name: "Create manifest.yaml" });
const retryButton = () => screen.findByRole("button", { name: "Try again" });

function sentBody(call: number): unknown {
  const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return JSON.parse(String(init.body));
}

describe("ManifestBootstrap", () => {
  it("sends nothing until the button is pressed", async () => {
    render(<ManifestBootstrap payload={PAYLOAD} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(createButton()).toBeTruthy();
  });

  it("says where layout.yaml comes from and that the gate does not wait", () => {
    render(<ManifestBootstrap payload={PAYLOAD} />);

    const text = document.body.textContent;
    expect(text).toMatch(/layout\.yaml is not created here/);
    expect(text).toMatch(/belongs to the layout step/);
    expect(text).toMatch(/gate bundle works without/);
    expect(text).toMatch(/already exists there, this one replaces it/);
  });

  it("posts the ratified answers, then downloads only on a second press", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(created());
    render(<ManifestBootstrap payload={PAYLOAD} />);

    await user.click(createButton());
    const download = await screen.findByRole("button", {
      name: "Download manifest.yaml",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(BOOTSTRAP_ENDPOINT);
    expect(init.method).toBe("POST");
    expect(sentBody(0)).toEqual(PAYLOAD);
    expect(harness.downloadBlob).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Contents of manifest.yaml").textContent).toBe(
      YAML,
    );

    await user.click(download);
    const [blob, name] = harness.downloadBlob.mock.calls[0] as [Blob, string];
    expect(name).toBe("manifest.yaml");
    expect(blob.size).toBe(YAML.length);
  });

  it("shows progress and ignores a second press while it waits", async () => {
    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
    );
    render(<ManifestBootstrap payload={PAYLOAD} />);
    const button = createButton() as HTMLButtonElement;

    // Two presses in one batch: `disabled` has not rendered yet for the second.
    act(() => {
      button.click();
      button.click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status").textContent).toBe(
      "Creating manifest.yaml…",
    );
    expect(button.disabled).toBe(true);

    await act(async () => {
      answer(created());
    });
    expect(screen.getByRole("status").textContent).toBe(
      "manifest.yaml is ready.",
    );
  });

  const json = (status: number, error: string, headers?: HeadersInit) => () =>
    Promise.resolve(Response.json({ error }, { status, headers }));
  const failures: Array<[string, () => Promise<Response>, RegExp]> = [
    ["400", json(400, "system is required"), /system is required/],
    ["401", json(401, "unauthorized"), /Your session has ended/],
    ["403", json(403, "forbidden"), /not accepted from this page/],
    ["413", json(413, "Request body is too large"), /too large/],
    ["429", json(429, "slow", { "Retry-After": "12" }), /about 12 seconds/],
    ["500", json(500, "Could not write the manifest."), /Could not write/],
    ["503", json(503, "No CLI here."), /cannot create the manifest/],
    ["504", json(504, "Took too long."), /Took too long/],
    [
      "a 500 that is not JSON",
      () => Promise.resolve(new Response("<html>", { status: 500 })),
      /could not be created/,
    ],
    [
      "a 200 without the file",
      () => Promise.resolve(Response.json({ files: [] })),
      /held no manifest\.yaml/,
    ],
    [
      "a network failure",
      () => Promise.reject(new TypeError("Failed to fetch")),
      /Could not reach the server/,
    ],
  ];

  it.each(failures)(
    "%s: says what happened, and a retry sends the same answers",
    async (_, respond, copy) => {
      const user = userEvent.setup();
      fetchMock.mockImplementationOnce(respond);
      render(<ManifestBootstrap payload={PAYLOAD} />);
      await user.click(createButton());

      const retry = await retryButton();
      expect(screen.getByRole("alert").textContent).toMatch(copy);

      fetchMock.mockResolvedValueOnce(created());
      await user.click(retry);
      await screen.findByRole("button", { name: "Download manifest.yaml" });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(sentBody(fetchMock.mock.calls.length - 1)).toEqual(PAYLOAD);
    },
  );

  it("aborts the request when the screen goes away", () => {
    fetchMock.mockReturnValue(new Promise<Response>(() => {}));
    const { unmount } = render(<ManifestBootstrap payload={PAYLOAD} />);
    act(() => createButton().click());
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal?.aborted).toBe(false);

    unmount();

    expect(init.signal?.aborted).toBe(true);
  });

  describe("the time limit", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Rejects the way `fetch` does when its signal ends it. */
    const endedBy = (init: RequestInit | undefined) =>
      new Promise<never>((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      });

    it.each([
      ["no headers arrive", (init?: RequestInit) => endedBy(init)],
      [
        "the body never ends",
        async (init?: RequestInit) => {
          const response = created();
          response.json = () => endedBy(init);
          return response;
        },
      ],
    ])("stops waiting when %s, and can be retried", async (_, respond) => {
      fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) =>
        respond(init),
      );
      render(<ManifestBootstrap payload={PAYLOAD} />);
      act(() => createButton().click());

      await act(() =>
        vi.advanceTimersByTimeAsync(BOOTSTRAP_CLIENT_TIMEOUT_MS - 1),
      );
      expect(screen.queryByRole("alert")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByRole("alert").textContent).toMatch(
        /did not answer in time/,
      );

      fetchMock.mockResolvedValueOnce(created());
      await act(async () => {
        screen.getByRole("button", { name: "Try again" }).click();
      });
      expect(
        screen.getByRole("button", { name: "Download manifest.yaml" }),
      ).toBeTruthy();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("stops waiting when the token request before a retry gets no answer", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((url: string) =>
        url === BOOTSTRAP_ENDPOINT
          ? Promise.resolve(
              Response.json({ error: CSRF_ERROR_CODE }, { status: 403 }),
            )
          : answerLater,
      );
      let answer: (response: Response) => void = () => {};
      const answerLater = new Promise<Response>((resolve) => {
        answer = resolve;
      });
      render(<ManifestBootstrap payload={PAYLOAD} />);
      act(() => createButton().click());

      await act(() => vi.advanceTimersByTimeAsync(BOOTSTRAP_CLIENT_TIMEOUT_MS));
      expect(screen.getByRole("alert").textContent).toMatch(
        /did not answer in time/,
      );

      // A late token changes nothing on screen.
      await act(async () => {
        answer(Response.json({ token: "t" }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("alert").textContent).toMatch(
        /did not answer in time/,
      );
      // And anything still sent after it carries the ended signal.
      const [url, init] = fetchMock.mock.lastCall as [string, RequestInit];
      expect(url).toBe(BOOTSTRAP_ENDPOINT);
      expect(init.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the text on screen when the browser refuses the download", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(created());
    harness.downloadBlob.mockReturnValue({
      success: false,
      error: new Error("blocked"),
    });
    render(<ManifestBootstrap payload={PAYLOAD} />);
    await user.click(createButton());
    await user.click(
      await screen.findByRole("button", { name: "Download manifest.yaml" }),
    );

    expect(screen.getByRole("alert").textContent).toMatch(/would not save/);
    expect(screen.getByLabelText("Contents of manifest.yaml")).toBeTruthy();
  });
});
