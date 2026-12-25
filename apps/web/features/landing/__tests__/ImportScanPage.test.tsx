import React from "react";
import { describe, it, beforeEach, vi } from "vitest";
import assert from "node:assert/strict";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ImportScanPage } from "../ImportScanPage";
import { MAX_PROJECT_NAME_CHARS } from "@/lib/project-scan/limits";

const routerReplace = vi.hoisted(() => vi.fn());
const searchParams = vi.hoisted(() => new URLSearchParams("name=Demo"));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: routerReplace,
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/projects/new/import/scan",
  useSearchParams: () => searchParams,
  useParams: () => ({}),
}));

describe("ImportScanPage", () => {
  beforeEach(() => {
    routerReplace.mockReset();
    searchParams.set("name", "Demo");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          verdict: "pass",
          exitCode: 0,
          projectName: "Demo",
          layoutExcerpt: "contexts: {}\n",
          filesScanned: 1,
          reportMarkdown: null,
          errorMessage: null,
        }),
      }),
    );
  });

  /** Upload once the page has its answer to the availability request. */
  async function offeredInput(): Promise<HTMLInputElement> {
    const input = screen.getByLabelText(/upload a zip/i) as HTMLInputElement;
    await waitFor(() => assert.equal(input.disabled, false));
    return input;
  }

  const posts = () =>
    vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST");

  it("the import page does not send a file when the scan answers 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 404 }),
    );
    const user = userEvent.setup();
    render(<ImportScanPage />);
    await screen.findByText("Upload scan is not available on this server.");

    await user.upload(
      screen.getByLabelText(/upload a zip/i),
      new File(["PK"], "repo.zip", { type: "application/zip" }),
    );
    await user.click(screen.getByRole("button", { name: /run scan/i }));
    assert.equal(posts().length, 0);
  });

  it("shows the zip upload control and the carried project name", () => {
    render(<ImportScanPage />);
    assert.ok(screen.getByRole("heading", { name: "Scan existing project" }));
    assert.ok(screen.getByLabelText(/upload a zip/i));
    assert.match(document.body.textContent || "", /Project:\s*Demo/);
  });

  it("posts the zip to /api/projects/scan and shows a pass panel", async () => {
    const user = userEvent.setup();
    render(<ImportScanPage />);
    const input = await offeredInput();
    const file = new File(["PK\u0003\u0004"], "repo.zip", {
      type: "application/zip",
    });
    await user.upload(input, file);
    await user.click(screen.getByRole("button", { name: /run scan/i }));

    await waitFor(() => {
      assert.ok(screen.getByText("Scan passed"));
    });
    assert.equal(posts().length, 1);
    assert.equal(posts()[0]?.[0], "/api/projects/scan");
  });

  it("does not upload when the carried name exceeds the scan limit", async () => {
    searchParams.set("name", "x".repeat(MAX_PROJECT_NAME_CHARS + 1));
    const user = userEvent.setup();
    render(<ImportScanPage />);
    const input = await offeredInput();
    await user.upload(
      input,
      new File(["PK"], "repo.zip", { type: "application/zip" }),
    );
    const run = screen.getByRole("button", { name: /run scan/i });
    assert.equal((run as HTMLButtonElement).disabled, true);
    assert.ok(screen.getByRole("alert"));
    assert.match(
      screen.getByRole("alert").textContent || "",
      new RegExp(`exceeds ${MAX_PROJECT_NAME_CHARS}`),
    );
    assert.equal(posts().length, 0);
  });

  it("surfaces a rejected zip (zip-slip) without spinning", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({
          error: "Zip contains an unsafe path and was rejected",
          reason: "zip-slip",
        }),
      }),
    );
    const user = userEvent.setup();
    render(<ImportScanPage />);
    const input = await offeredInput();
    await user.upload(
      input,
      new File(["PK"], "evil.zip", { type: "application/zip" }),
    );
    await user.click(screen.getByRole("button", { name: /run scan/i }));
    await waitFor(() => {
      assert.match(
        document.body.textContent || "",
        /unsafe path and was rejected/,
      );
    });
    assert.equal(screen.queryByText("Scanning"), null);
  });
});
