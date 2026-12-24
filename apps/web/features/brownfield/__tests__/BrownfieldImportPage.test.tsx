import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import {
  BrownfieldImportPage,
  looksLikeZip,
  isHandoffResponse as isHandoffResponseForTest,
} from "../BrownfieldImportPage";

// jest-dom is NOT registered by apps/web/vitest.setup.ts — toBeTruthy(),
// toBeNull() and getAttribute() only. React is not imported: the Vitest config
// compiles JSX with the automatic runtime and an unused binding is a
// pre-commit ESLint error.

const routerPush = vi.hoisted(() => vi.fn());
const routerReplace = vi.hoisted(() => vi.fn());
const searchParams = vi.hoisted(() => new URLSearchParams("name=Acme 0"));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: routerPush,
    replace: routerReplace,
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/projects/new/import/artifacts",
  useSearchParams: () => searchParams,
  useParams: () => ({}),
}));

/**
 * A fresh carried name per test.
 *
 * `getBrownfieldDraftStore` memoises one store per seed in a MODULE-level
 * registry with its own snapshot cache, so clearing `localStorage` between
 * tests would not invalidate it and a draft saved by one test would leak into
 * the next. A distinct seed sidesteps the shared cache entirely.
 */
let seed = 0;
function currentName(): string {
  return `Acme ${seed}`;
}

const HANDOFF_OK = {
  source: "handoff-artifacts",
  verdict: "ingested",
  exitCode: null,
  projectName: "Acme",
  layoutExcerpt: "contexts:\n  orders: {}\n",
  filesScanned: null,
  reportMarkdown: "# Conformance report\n\n2 violations\n",
  errorMessage: null,
  artifacts: {
    present: ["hexagen-report.md", "layout.yaml"],
    missing: [],
    reportHtmlPresent: false,
    manifestExcerpt: null,
    suppressions: [],
    suppressionCount: 0,
    baselineVersion: null,
    baselineEntryCount: null,
  },
  warnings: [],
};

function reply(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  } as unknown as Response;
}

function stubFetch(response: Response | Error) {
  const mock =
    response instanceof Error
      ? vi.fn().mockRejectedValue(response)
      : vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", mock);
  return mock;
}

/**
 * The upload POSTs, and nothing else.
 *
 * The tier picker now probes `/api/projects/scan/github` with a GET on mount so
 * the repo-URL card can state whether this deployment runs the endpoint. That
 * probe is a fetch call, so a bare `mock.calls.length` no longer counts what
 * these tests mean by "did we touch the network". Filtering by method is the
 * same fix `useGithubScan.test.ts` already uses.
 */
function postCalls(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === "POST",
  );
}

const ZIP = () =>
  new File(["PK"], "hexagen-handoff.zip", {
    type: "application/zip",
  });

/** Re-queried each time: the card's `disabled` flips when the probe answers. */
function cloneRadio(): HTMLInputElement {
  return screen.getByRole("radio", {
    name: /Public repo URL/,
  }) as HTMLInputElement;
}

/** Walk S1 -> the upload screen the way a user does. */
async function gotoUpload(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("radio", { name: /Artifacts only/ }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return screen.getByLabelText(
    /Handoff zip, or the individual artifact files/i,
  );
}

describe("BrownfieldImportPage", () => {
  beforeEach(() => {
    seed += 1;
    searchParams.set("name", currentName());
    routerPush.mockReset();
    routerReplace.mockReset();
    stubFetch(reply(200, HANDOFF_OK));
  });

  describe("S1 — the tier picker", () => {
    it("is the first screen, and Continue is inert until a tier is picked", () => {
      render(<BrownfieldImportPage />);
      expect(
        screen.getByRole("heading", {
          name: "How should we read your codebase?",
        }),
      ).toBeTruthy();
      const cont = screen.getByRole("button", {
        name: "Continue",
      }) as HTMLButtonElement;
      expect(cont.disabled).toBe(true);
    });

    it("sends the zip tier to the Tier-C screen that already ships, carrying the name", async () => {
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      await user.click(screen.getByRole("radio", { name: /Upload a zip/ }));
      await user.click(screen.getByRole("button", { name: "Continue" }));
      expect(routerPush).toHaveBeenCalledWith(
        `/projects/new/import/scan?name=${encodeURIComponent(currentName())}`,
      );
    });

    it("sends the repo-URL tier to the Tier-B screen once the endpoint answers", async () => {
      // The default stub answers the availability probe 200, which the probe
      // reads as "the endpoint is there" — the same way a real 405 is read.
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      await waitFor(() => {
        expect(cloneRadio().disabled).toBe(false);
      });
      await user.click(cloneRadio());
      await user.click(screen.getByRole("button", { name: "Continue" }));
      expect(routerPush).toHaveBeenCalledWith(
        `/projects/new/import/github?name=${encodeURIComponent(currentName())}`,
      );
    });

    it("blocks the repo-URL tier on a deployment that 404s the endpoint", async () => {
      // `BROWNFIELD_GITHUB_SCAN` is off by default, so this is the state most
      // deployments are in. The card says so instead of claiming the tier was
      // never built — and it does not offer a Continue that lands on a 404.
      stubFetch(reply(404, { error: "Not found" }));
      render(<BrownfieldImportPage />);
      await waitFor(() => {
        expect(cloneRadio().disabled).toBe(true);
      });
      expect(document.body.textContent).toMatch(
        /This deployment does not run the GitHub scan endpoint/,
      );
      expect(document.body.textContent).not.toMatch(/not available yet/i);
      expect(routerPush).not.toHaveBeenCalled();
    });

    it("opens the upload screen for the artifacts tier without touching the network", async () => {
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      await gotoUpload(user);
      expect(
        screen.getByRole("heading", { name: "Upload your scan artifacts" }),
      ).toBeTruthy();
      expect(postCalls(vi.mocked(fetch)).length).toBe(0);
    });

    it("redirects to the shared name step when no name was carried in", async () => {
      searchParams.delete("name");
      render(<BrownfieldImportPage />);
      await waitFor(() => {
        expect(routerReplace).toHaveBeenCalledWith(
          "/projects/new/name?path=artifacts",
        );
      });
      searchParams.set("name", currentName());
    });
  });

  describe("the upload itself", () => {
    it("posts a lone zip as the `zip` part, with the carried name", async () => {
      const user = userEvent.setup();
      const fetchMock = stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        expect(postCalls(fetchMock).length).toBe(1);
      });
      expect(postCalls(fetchMock)[0][0]).toBe("/api/projects/scan/artifacts");
      const init = postCalls(fetchMock)[0][1] as RequestInit;
      expect(init.method).toBe("POST");
      const form = init.body as FormData;
      expect(form.get("name")).toBe(currentName());
      expect((form.get("zip") as File).name).toBe("hexagen-handoff.zip");
      expect(form.get("files")).toBeNull();
    });

    it("posts several loose artifacts as `files` parts", async () => {
      const user = userEvent.setup();
      const fetchMock = stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, [
        new File(["# report"], "hexagen-report.md", { type: "text/markdown" }),
        new File(["contexts: {}"], "layout.yaml", { type: "text/yaml" }),
      ]);
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        expect(postCalls(fetchMock).length).toBe(1);
      });
      const [, init] = postCalls(fetchMock)[0];
      const form = (init as RequestInit).body as FormData;
      expect(form.getAll("files").length).toBe(2);
      expect(form.get("zip")).toBeNull();
    });

    it("refuses a zip mixed with loose files before spending a round trip", async () => {
      const user = userEvent.setup();
      const fetchMock = stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, [
        ZIP(),
        new File(["# report"], "hexagen-report.md", { type: "text/markdown" }),
      ]);
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      expect(screen.getByRole("alert").textContent).toMatch(
        /Select the handoff zip on its own/,
      );
      expect(postCalls(fetchMock).length).toBe(0);
    });

    it("renders the report and does NOT navigate away from it", async () => {
      const user = userEvent.setup();
      stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        expect(screen.getByText("Artifacts ingested")).toBeTruthy();
      });
      expect(document.body.textContent).toMatch(/2 violations/);
      // The house rule: a flow that ends on a result screen never pushes from
      // the success arm. The user leaves by pressing something — and now that
      // S3 exists, the something is "Continue", which is still a press.
      expect(routerPush).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: /Continue/ })).toBeTruthy();
      // Still on the ingest result, not teleported onwards.
      expect(screen.getByText("Artifacts ingested")).toBeTruthy();
    });

    it("announces the outcome in a live region, not only visually", async () => {
      const user = userEvent.setup();
      stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        const region = document.body.querySelector('[role="status"]');
        expect(region?.textContent).toMatch(/Artifacts ingested/);
      });
    });

    // Raised in review on #626: Continue was offered for ANY non-null result,
    // including `verdict: "incomplete"` -- no report, so nothing for S3 to
    // ratify. Worse than a dead end: Back from S3 goes to the tier picker, not
    // here, so a retryable upload became a restart.
    it("offers no Continue when the handoff produced no report", async () => {
      const user = userEvent.setup();
      stubFetch(
        reply(200, {
          ...HANDOFF_OK,
          verdict: "incomplete",
          reportMarkdown: null,
          errorMessage: "The upload contained no hexagen-report.md.",
          artifacts: {
            ...HANDOFF_OK.artifacts,
            missing: ["hexagen-report.md"],
          },
        }),
      );
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      // The retry action stays; the way forward does not.
      expect(
        await screen.findByRole("button", {
          name: /upload different artifacts/i,
        }),
      ).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^continue$/i })).toBeNull();
    });

    it("surfaces an incomplete handoff rather than pretending it passed", async () => {
      const user = userEvent.setup();
      stubFetch(
        reply(200, {
          ...HANDOFF_OK,
          verdict: "incomplete",
          reportMarkdown: null,
          errorMessage:
            "The upload contained no hexagen-report.md. Re-run `hexagen scan --handoff` and upload the zip it produces.",
          artifacts: {
            ...HANDOFF_OK.artifacts,
            missing: ["hexagen-report.md"],
          },
        }),
      );
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        expect(screen.getByText("Handoff was incomplete")).toBeTruthy();
      });
      expect(document.body.textContent).toMatch(/no hexagen-report\.md/);
    });
  });

  describe("every status the route can return", () => {
    async function upload(response: Response | Error) {
      const user = userEvent.setup();
      stubFetch(response);
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );
      return user;
    }

    it("400 — blocks the run and repeats the route's own message", async () => {
      await upload(
        reply(400, {
          error:
            "No hexagen handoff artifacts were uploaded. Upload the zip produced by `hexagen scan --handoff`, or its files.",
          reason: "no-artifacts",
        }),
      );
      await waitFor(() => {
        expect(
          screen.getByRole("heading", {
            name: "That upload could not be used",
          }),
        ).toBeTruthy();
      });
      // Verbatim, because the route's wording is more specific than anything
      // this screen could paraphrase.
      expect(document.body.textContent).toMatch(
        /No hexagen handoff artifacts were uploaded/,
      );
      expect(
        screen.getByRole("button", { name: "Try another way" }),
      ).toBeTruthy();
    });

    it("413 — blocks, and points at the tier that accepts a big archive", async () => {
      await upload(
        reply(413, {
          error: "Request body is too large (exceeds 2,359,296 bytes)",
        }),
      );
      await waitFor(() => {
        expect(
          screen.getByRole("heading", { name: "That upload is too large" }),
        ).toBeTruthy();
      });
      expect(document.body.textContent).toMatch(/exceeds 2,359,296 bytes/);
      expect(document.body.textContent).toMatch(/'Upload a zip' tier/);
    });

    it("403 — stays put and explains the origin check", async () => {
      await upload(
        reply(403, { success: false, error: "Cross-origin request rejected" }),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /not accepted from this page/,
        );
      });
      // Not `blocked`: pressing the same button again is a perfectly reasonable
      // recovery, so the upload screen must still be there.
      expect(
        screen.getByRole("button", { name: "Upload and parse" }),
      ).toBeTruthy();
    });

    it("429 — stays put and quotes Retry-After in seconds", async () => {
      await upload(
        reply(
          429,
          { success: false, error: "Too many requests. Please slow down." },
          { "Retry-After": "37" },
        ),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /Too many uploads in a short time/,
        );
      });
      expect(screen.getByRole("alert").textContent).toMatch(
        /Try again in about 37 seconds/,
      );
    });

    it("429 from the daily limit says so, with the route's message", async () => {
      await upload(
        reply(
          429,
          {
            error:
              "You've reached the free-tier daily limit of 5 project scans. It resets at midnight UTC.",
            kind: "scan",
          },
          { "Retry-After": "3600" },
        ),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /scan limit has been reached/,
        );
      });
      expect(screen.getByRole("alert").textContent).toMatch(
        /resets at midnight UTC/,
      );
    });

    it("429 without a Retry-After header degrades to a vaguer instruction", async () => {
      await upload(reply(429, { success: false, error: "Too many requests." }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /Wait a moment and try again/,
        );
      });
    });

    it("500 — stays put, says nothing was saved", async () => {
      await upload(
        reply(500, {
          error: "Could not parse the uploaded handoff artifacts.",
        }),
      );
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /We could not parse those artifacts/,
        );
      });
      expect(screen.getByRole("alert").textContent).toMatch(
        /Nothing was saved/,
      );
    });

    it("an unrecognised status still yields actionable copy", async () => {
      await upload(reply(418, null));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /The server responded with HTTP 418/,
        );
      });
    });

    it("a 200 with an unexpected body is not treated as a result", async () => {
      await upload(reply(200, { hello: "world" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /unexpected response/,
        );
      });
      expect(screen.queryByText("Artifacts ingested")).toBeNull();
    });

    it("a fetch that never reached the server says so", async () => {
      await upload(new TypeError("Failed to fetch"));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toMatch(
          /Could not reach the server/,
        );
      });
      expect(screen.getByRole("alert").textContent).toMatch(
        /Nothing was uploaded/,
      );
    });
  });

  describe("recovery out of `blocked`", () => {
    it("walks back to the tier picker, which is the machine's own recovery edge", async () => {
      const user = userEvent.setup();
      stubFetch(reply(400, { error: "Upload must be a .zip archive" }));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: "Try another way" }),
        ).toBeTruthy();
      });
      await user.click(screen.getByRole("button", { name: "Try another way" }));

      expect(
        screen.getByRole("heading", {
          name: "How should we read your codebase?",
        }),
      ).toBeTruthy();
      // The tier is remembered, so re-entering costs one press, not three.
      expect(
        (
          screen.getByRole("radio", {
            name: /Artifacts only/,
          }) as HTMLInputElement
        ).checked,
      ).toBe(true);
    });
  });

  describe("review fixes (#595)", () => {
    it("treats a 200 with a malformed artifacts object as an unexpected response", async () => {
      // The guard checked `typeof artifacts === "object"` but not that
      // `present`/`missing` are arrays -- and the render path reads
      // `artifacts.present.length`. So the shape that actually crashed was the
      // one the guard let through.
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      stubFetch(
        reply(200, {
          ...HANDOFF_OK,
          artifacts: { reportHtmlPresent: false },
        }),
      );
      await user.upload(input, ZIP());
      await user.click(screen.getByRole("button", { name: /Upload/i }));

      await waitFor(() => {
        // Appears twice by design: once in the alert, once in the polite
        // live region. Asserting "at least one" rather than "exactly one".
        expect(
          screen.getAllByText(/returned an unexpected response/i).length,
        ).toBeGreaterThan(0);
      });
    });

    it("routes an unambiguous zip media type without a .zip name as the zip part", () => {
      // `.json` is in the input's accept list, so this file can actually be
      // staged; its NAME does not end in .zip, so only the media-type branch
      // can classify it.
      expect(
        looksLikeZip(
          new File(["PK"], "handoff.json", { type: "application/zip" }),
        ),
      ).toBe(true);
    });

    it("does NOT route an octet-stream file as a zip", () => {
      // The server's isZipFile accepts octet-stream, but it only ever runs on
      // a file already in the zip field. Copying that permissiveness into the
      // client's ROUTING decision would send a single manifest.yaml — which
      // browsers often report as octet-stream — into the zip slot, where the
      // server would fail to unzip it. A regression on the common path to fix
      // a rare one.
      expect(
        looksLikeZip(
          new File(["x"], "manifest.yaml", {
            type: "application/octet-stream",
          }),
        ),
      ).toBe(false);
      expect(
        looksLikeZip(
          new File(["PK"], "handoff.zip", { type: "application/octet-stream" }),
        ),
      ).toBe(true);
    });

    it("gives size-specific guidance when a 400 says the zip is too large", async () => {
      // The route returns 400 for BOTH a malformed handoff and an oversized
      // one, so a single hint was wrong for one of them.
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      stubFetch(
        reply(400, {
          error: "Handoff zip is too large (exceeds 2,097,152 bytes)",
        }),
      );
      await user.upload(input, ZIP());
      await user.click(screen.getByRole("button", { name: /Upload/i }));

      await waitFor(() => {
        expect(
          screen.getAllByText(/zipped the repository/i).length,
        ).toBeGreaterThan(0);
      });
    });

    it("clears the file input on reset so the same file can be retried", async () => {
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      const input = (await gotoUpload(user)) as HTMLInputElement;
      stubFetch(reply(200, HANDOFF_OK));
      await user.upload(input, ZIP());
      expect(input.files?.length).toBe(1);
      await user.click(screen.getByRole("button", { name: /Upload/i }));

      await waitFor(() =>
        expect(
          screen.getAllByText(/Artifacts ingested/i).length,
        ).toBeGreaterThan(0),
      );
      await user.click(
        screen.getByRole("button", { name: /Upload different artifacts/i }),
      );

      // Remounted, so the control no longer holds the previous FileList.
      const fresh = screen.getByLabelText(
        /Handoff zip, or the individual artifact files/i,
      ) as HTMLInputElement;
      expect(fresh.files?.length ?? 0).toBe(0);
    });

    it("rejects a 200 whose warnings are not strings", () => {
      // Warnings render as React children (`<li>{warning}</li>`), and React
      // THROWS on a non-primitive child. The element type is a crash surface.
      expect(
        isHandoffResponseForTest({ ...HANDOFF_OK, warnings: [{ msg: "x" }] }),
      ).toBe(false);
      expect(isHandoffResponseForTest(HANDOFF_OK)).toBe(true);
    });

    it("distinguishes an unparseable body from a well-formed wrong shape", async () => {
      // `.catch(() => null)` made a malformed body and a literal null body
      // indistinguishable. app/lib/fetch-json.ts exists to stop exactly that.
      const user = userEvent.setup();
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => {
            throw new SyntaxError("Unexpected token < in JSON");
          },
        } as unknown as Response),
      );
      await user.upload(input, ZIP());
      await user.click(screen.getByRole("button", { name: /Upload/i }));

      await waitFor(() => {
        expect(screen.getAllByText(/not valid JSON/i).length).toBeGreaterThan(
          0,
        );
      });
    });
  });

  /**
   * The routing this packet existed to add.
   *
   * Before it, `LayoutRatify/`, `FindingsReview/` and `Report/` were complete,
   * tested and imported by NOTHING — a grep found zero non-test importers — so
   * `SCAN_COMPLETE` could never be dispatched: its target state had nothing to
   * render. These tests walk the states the machine defines and assert the two
   * properties that must survive the wiring: the ingest result is never
   * teleported past, and an unmeasured tree is never presented as clean.
   */
  describe("S3–S7 — the ratification flow is reachable", () => {
    /** A handoff whose layout carries the `root:` the linter requires. */
    const HANDOFF_WITH_LAYOUT = {
      ...HANDOFF_OK,
      layoutExcerpt:
        "contexts:\n  orders:\n    root: packages/orders\n    layers:\n      domain: [src/domain]\n",
    };

    const S3_HEADING =
      "1 package found. Confirm whether it is a bounded context.";

    async function ingest(user: ReturnType<typeof userEvent.setup>) {
      stubFetch(reply(200, HANDOFF_WITH_LAYOUT));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );
      await waitFor(() => {
        expect(screen.getByText("Artifacts ingested")).toBeTruthy();
      });
    }

    it("dispatches SCAN_COMPLETE only from an explicit press", async () => {
      const user = userEvent.setup();
      await ingest(user);

      // Still on the ingest result. Nothing auto-advanced.
      expect(
        screen.queryByRole("heading", { name: /packages? found/ }),
      ).toBeNull();

      await user.click(screen.getByRole("button", { name: /Continue/ }));

      // uploading -> scanning -> layout_ratify, folded through the machine.
      expect(screen.getByRole("heading", { name: S3_HEADING })).toBeTruthy();
      expect(routerPush).not.toHaveBeenCalled();
    });

    it("reaches the manifest screen from a ratified layout", async () => {
      const user = userEvent.setup();
      await ingest(user);
      await user.click(screen.getByRole("button", { name: /Continue/ }));
      await user.click(screen.getByRole("button", { name: "Continue" }));

      expect(screen.queryByRole("heading", { name: S3_HEADING })).toBeNull();
      expect(screen.getByDisplayValue(currentName())).toBeTruthy();
    });

    it("does NOT skip the findings screen when no findings were reported", async () => {
      // A Tier-A handoff carries no findings list. `freshFindingCountOf`
      // therefore returns a negative sentinel, never 0, so the machine routes
      // to `findings_review` rather than taking the zero-fresh shortcut to a
      // report that would read as a clean bill of health.
      const user = userEvent.setup();
      await ingest(user);
      await user.click(screen.getByRole("button", { name: /Continue/ }));
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await user.click(screen.getByRole("button", { name: "Continue" }));

      expect(document.body.textContent).toMatch(/not the same as a clean tree/);
      const button = screen.getByRole("button", {
        name: "Continue",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it("says why a layout cannot be confirmed instead of showing an empty grid", async () => {
      // HANDOFF_OK's layout names a context with no `root:`, which the linter
      // rejects. The screen must say so rather than claim the repository has no
      // packages in it.
      const user = userEvent.setup();
      stubFetch(reply(200, HANDOFF_OK));
      render(<BrownfieldImportPage />);
      const input = await gotoUpload(user);
      await user.upload(input, ZIP());
      await user.click(
        screen.getByRole("button", { name: "Upload and parse" }),
      );
      await waitFor(() => {
        expect(screen.getByText("Artifacts ingested")).toBeTruthy();
      });
      await user.click(screen.getByRole("button", { name: /Continue/ }));

      expect(screen.getByRole("alert").textContent).toMatch(/root/);
      const button = screen.getByRole("button", {
        name: "Continue",
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
    });

    it("rebuilds the manifest contexts after Back and an edited layout", async () => {
      const user = userEvent.setup();
      await ingest(user);
      await user.click(screen.getByRole("button", { name: /Continue/ }));
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await user.type(
        screen.getByLabelText("Description of orders"),
        "Takes orders",
      );

      await user.click(
        screen.getByRole("button", { name: "Back to the layout" }),
      );
      await user.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByDisplayValue("Takes orders")).toBeTruthy();

      await user.click(
        screen.getByRole("button", { name: "Back to the layout" }),
      );
      const name = screen.getByDisplayValue("orders");
      await user.clear(name);
      await user.type(name, "purchasing");
      await user.click(screen.getByRole("button", { name: "Continue" }));

      expect(
        (screen.getByLabelText("Name of context 1") as HTMLInputElement).value,
      ).toBe("purchasing");
      expect(screen.queryByDisplayValue("Takes orders")).toBeNull();
    });

    it("walks back from the manifest screen to the layout screen", async () => {
      const user = userEvent.setup();
      await ingest(user);
      await user.click(screen.getByRole("button", { name: /Continue/ }));
      await user.click(screen.getByRole("button", { name: "Continue" }));
      await user.click(screen.getAllByRole("button", { name: /^Back/ })[0]);

      expect(screen.getByRole("heading", { name: S3_HEADING })).toBeTruthy();
    });
  });
});
