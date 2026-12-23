import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { GithubScanPage } from "./GithubScanPage";

// jest-dom is NOT registered by apps/web/vitest.setup.ts — toBeTruthy(),
// toBeNull() and getAttribute() only. React is deliberately not imported: the
// Vitest config compiles JSX with the automatic runtime, and an unused binding
// is a pre-commit ESLint error.

const routerPush = vi.hoisted(() => vi.fn());
const searchParams = vi.hoisted(() => new URLSearchParams(""));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: routerPush,
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => "/projects/new/import/github",
  useSearchParams: () => searchParams,
  useParams: () => ({}),
}));

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function frame(payload: Record<string, unknown>): string {
  return `${JSON.stringify({ runId: "run-1", ...payload })}\n`;
}

function streamOf(lines: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of lines) controller.enqueue(encode(chunk));
      controller.close();
    },
  });
}

function fakeResponse(
  init: {
    status?: number;
    body?: ReadableStream<Uint8Array> | null;
    text?: string;
  } = {},
): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    body: init.body ?? null,
    headers: new Headers(),
    text: async () => init.text ?? "",
  } as unknown as Response;
}

const DONE_RESULT = {
  verdict: "violations",
  exitCode: 1,
  projectName: "checkout",
  layoutExcerpt: "contexts:\n  orders: {}",
  filesScanned: 2481,
  reportMarkdown: "# report",
  errorMessage: null,
};

const HAPPY_STREAM = () => [
  frame({
    type: "stage-start",
    stage: 0,
    label: "Clone",
    repo: "acme/checkout",
    ref: "main",
  }),
  frame({ type: "chunk", stage: 0, data: "remote: Enumerating objects: 2481" }),
  frame({ type: "stage-complete", stage: 0, durationMs: 1900 }),
  frame({ type: "stage-start", stage: 1, label: "Scan" }),
  frame({ type: "stage-complete", stage: 1, durationMs: 4200 }),
  frame({ type: "done", result: DONE_RESULT }),
];

let fetchMock: ReturnType<typeof vi.fn>;

/** Probe answer (GET) plus the POST answer. */
function stubFetch(post: (url: string) => Response, probeStatus = 405) {
  fetchMock = vi.fn((url: string, init?: RequestInit) =>
    Promise.resolve(
      (init?.method ?? "GET") === "GET"
        ? fakeResponse({ status: probeStatus })
        : post(url),
    ),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function postCalls() {
  return fetchMock.mock.calls.filter(
    ([, init]) => (init as RequestInit | undefined)?.method === "POST",
  );
}

beforeEach(() => {
  routerPush.mockReset();
  stubFetch(() => fakeResponse({ body: streamOf(HAPPY_STREAM()) }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The `<form>` the footer's submit button owns via its `form` attribute. */
function formElement(): HTMLFormElement {
  const form = document.querySelector("form");
  if (form === null) throw new Error("the repo-entry form is not rendered");
  return form;
}

/**
 * Render and wait for the availability probe to settle.
 *
 * Waiting is not incidental tidying: the submit button is disabled while the
 * probe is in flight (there is no point letting someone start a scan against an
 * endpoint we are still asking about), so the enable transition is both the
 * signal that the probe finished and an assertion worth making.
 */
async function renderPage() {
  render(<GithubScanPage />);
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Start scan" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
}

describe("GithubScanPage — the kill switch", () => {
  it("says the endpoint is switched off rather than showing a form that must fail", async () => {
    stubFetch(() => fakeResponse({ status: 404 }), 404);
    render(<GithubScanPage />);

    await waitFor(() =>
      expect(
        screen.getByText(/Scanning a GitHub repository is not available here/),
      ).toBeTruthy(),
    );
    // Not "something went wrong", and no retry affordance for a feature that
    // does not exist in this deployment.
    expect(screen.getByText(/switched off, not broken/)).toBeTruthy();
    expect(screen.queryByLabelText("Repository")).toBeNull();
    expect(screen.queryByRole("button", { name: "Start scan" })).toBeNull();
    expect(postCalls()).toHaveLength(0);
  });
});

describe("GithubScanPage — the entry form", () => {
  it("starts on the repo-entry screen without needing the name step", async () => {
    await renderPage();
    expect(screen.getByLabelText("Repository")).toBeTruthy();
    expect(screen.getByLabelText("Project name")).toBeTruthy();
    expect(screen.getByLabelText("Branch or tag")).toBeTruthy();
  });

  it("wires the footer's submit button to the form it is not inside", async () => {
    await renderPage();
    const button = screen.getByRole("button", { name: "Start scan" });
    expect(button.getAttribute("type")).toBe("submit");
    expect(button.getAttribute("form")).toBe(formElement().getAttribute("id"));
  });

  it("suggests the project name from the repository until the user types one", async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.type(
      screen.getByLabelText("Repository"),
      "acme/checkout-service",
    );
    expect(
      (screen.getByLabelText("Project name") as HTMLInputElement).value,
    ).toBe("checkout-service");

    await user.clear(screen.getByLabelText("Project name"));
    await user.type(screen.getByLabelText("Project name"), "Billing");
    await user.type(screen.getByLabelText("Repository"), "-two");
    // The suggestion never overwrites a name the user chose.
    expect(
      (screen.getByLabelText("Project name") as HTMLInputElement).value,
    ).toBe("Billing");
  });

  it("answers an incomplete form instead of leaving a dead button", async () => {
    await renderPage();
    fireEvent.submit(formElement());
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter a repository to scan.",
    );
    expect(postCalls()).toHaveLength(0);
  });

  it("advises on a non-GitHub host as it is typed, without a round trip", async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.type(
      screen.getByLabelText("Repository"),
      "https://gitlab.com/acme/checkout",
    );
    expect(
      screen.getByText(/Only github\.com repositories can be scanned here/),
    ).toBeTruthy();
    expect(postCalls()).toHaveLength(0);
  });
});

describe("GithubScanPage — a run that finishes", () => {
  it("streams, shows the result, and does NOT navigate away from it", async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.type(screen.getByLabelText("Repository"), "acme/checkout");
    // Clicked, not submitted programmatically: the footer button lives OUTSIDE
    // the form and reaches it through the `form` attribute, so this is the one
    // test that exercises that association end to end.
    await user.click(screen.getByRole("button", { name: "Start scan" }));

    await waitFor(() =>
      expect(screen.getByText("Scan found violations")).toBeTruthy(),
    );
    expect(screen.getByText("Scanning acme/checkout @ main")).toBeTruthy();
    // The clone's own output, verbatim.
    expect(screen.getByText(/remote: Enumerating objects: 2481/)).toBeTruthy();

    // The standing house rule: a flow that ends on a log/telemetry surface
    // never routes away from it. The user leaves by pressing something.
    expect(routerPush).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Back to import options" }),
    ).toBeTruthy();
  });

  it("can start another scan after a SUCCESSFUL one", async () => {
    // Regression. `scanning` has exactly two outgoing edges (`layout_ratify`
    // and `blocked`), so folding TRY_ANOTHER_TIER + SELECT_TIER from a
    // completed run is rejected by the machine and returns `scanning`
    // unchanged — the button was inert. A completed scan is re-entered, not
    // transitioned back through.
    const user = userEvent.setup();
    await renderPage();
    await user.type(screen.getByLabelText("Repository"), "acme/checkout");
    fireEvent.submit(formElement());
    await waitFor(() =>
      expect(screen.getByText("Scan found violations")).toBeTruthy(),
    );

    await user.click(
      screen.getByRole("button", { name: "Scan a different repository" }),
    );
    expect(screen.getByLabelText("Repository")).toBeTruthy();
    // The typed reference survives, because "a different repository" almost
    // always means editing this one.
    expect(
      (screen.getByLabelText("Repository") as HTMLInputElement).value,
    ).toBe("acme/checkout");
    // And the previous run's result is gone rather than lingering under a form.
    expect(screen.queryByText("Scan found violations")).toBeNull();
  });

  it("posts exactly one scan for one submit", async () => {
    const user = userEvent.setup();
    await renderPage();
    await user.type(screen.getByLabelText("Repository"), "acme/checkout");
    fireEvent.submit(formElement());
    await waitFor(() =>
      expect(screen.getByText("Scan found violations")).toBeTruthy(),
    );
    expect(postCalls()).toHaveLength(1);
    expect(JSON.parse(String(postCalls()[0][1].body))).toEqual({
      name: "checkout",
      repoUrl: "acme/checkout",
    });
  });
});

describe("GithubScanPage — a run that is blocked", () => {
  it("shows the failure, offers another tier, and keeps no result", async () => {
    stubFetch(() =>
      fakeResponse({
        body: streamOf([
          frame({ type: "stage-start", stage: 0, label: "Clone" }),
          frame({
            type: "error",
            code: "clone_failed",
            message: "The repository could not be cloned.",
            reason: "preflight",
          }),
        ]),
      }),
    );

    const user = userEvent.setup();
    await renderPage();
    await user.type(screen.getByLabelText("Repository"), "acme/private-repo");
    fireEvent.submit(formElement());

    await waitFor(() =>
      expect(
        screen.getAllByText("That repository could not be cloned").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getByText(/has to be PUBLIC/)).toBeTruthy();
    expect(screen.queryByText("Scan found violations")).toBeNull();

    // "blocked" is recoverable: a different repository, or a different tier.
    const another = screen.getByRole("button", {
      name: "Scan a different repository",
    });
    expect(
      screen.getByRole("button", { name: "Try another way" }),
    ).toBeTruthy();

    await user.click(another);
    // Back on the form, with what was typed still there.
    expect(
      (screen.getByLabelText("Repository") as HTMLInputElement).value,
    ).toBe("acme/private-repo");
  });

  it("reports a stream that dies mid-clone as a stopped run, not a hang", async () => {
    stubFetch(() =>
      fakeResponse({
        body: streamOf([
          frame({ type: "stage-start", stage: 0, label: "Clone" }),
        ]),
      }),
    );

    const user = userEvent.setup();
    await renderPage();
    await user.type(screen.getByLabelText("Repository"), "acme/checkout");
    fireEvent.submit(formElement());

    await waitFor(() =>
      expect(
        screen.getAllByText("The scan stopped before it finished").length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getByText(/counted against today's scan limit/)).toBeTruthy();
  });
});

describe("GithubScanPage — from the finished scan into ratification", () => {
  const FINDING = {
    rule: "domain-layer-import",
    file: "packages/orders/src/domain/order.ts",
    specifier: "node:fs",
    message: "domain imports node:fs",
  };
  const NO_ENTRIES = { fresh: [], baselined: [], stale: [], expired: [] };

  const S3_HEADING =
    "1 package found. Confirm whether it is a bounded context.";
  const FORM_LABEL = "Repository";

  /** A finished run whose layout names one usable package. */
  function scanReply(
    overrides: Record<string, unknown> = {},
    context = "orders",
  ) {
    return fakeResponse({
      body: streamOf([
        frame({ type: "stage-start", stage: 0, label: "Clone" }),
        frame({
          type: "done",
          result: {
            ...DONE_RESULT,
            layoutExcerpt: `contexts:\n  ${context}:\n    root: packages/${context}\n    layers:\n      domain: [src/domain]\n`,
            ...overrides,
          },
        }),
      ]),
    });
  }

  function stubScan(overrides: Record<string, unknown> = {}) {
    stubFetch(() => scanReply(overrides));
  }

  async function finishScan(user: ReturnType<typeof userEvent.setup>) {
    await renderPage();
    await user.type(screen.getByLabelText(FORM_LABEL), "acme/checkout");
    fireEvent.submit(formElement());
    await screen.findByRole("button", { name: "Back to import options" });
  }

  function continueButton() {
    return screen.getByRole("button", { name: "Continue" });
  }

  it("moves on only when Continue is pressed", async () => {
    const user = userEvent.setup();
    stubScan();
    await finishScan(user);

    // The result is still there; nothing advanced by itself.
    expect(screen.getByText("Scan found violations")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: S3_HEADING })).toBeNull();

    await user.click(continueButton());
    expect(screen.getByRole("heading", { name: S3_HEADING })).toBeTruthy();
    expect(routerPush).not.toHaveBeenCalled();
    expect(postCalls()).toHaveLength(1);
  });

  it("offers no Continue when the scan came back without a report", async () => {
    const user = userEvent.setup();
    stubScan({ reportMarkdown: null });
    await finishScan(user);

    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(screen.getByText(/came back without a report/)).toBeTruthy();
  });

  it("offers no Continue on a verdict that measured nothing", async () => {
    const user = userEvent.setup();
    stubScan({ verdict: "could-not-run", errorMessage: "no workspaces" });
    await finishScan(user);

    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("offers no Continue on a blocked run", async () => {
    const user = userEvent.setup();
    stubFetch(() =>
      fakeResponse({
        body: streamOf([
          frame({ type: "error", code: "timeout", message: "Out of time." }),
        ]),
      }),
    );
    await renderPage();
    await user.type(screen.getByLabelText(FORM_LABEL), "acme/checkout");
    fireEvent.submit(formElement());

    await screen.findByRole("button", { name: "Try another way" });
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("walks layout, manifest, findings and report in order", async () => {
    const user = userEvent.setup();
    stubScan({
      findings: { collected: true, ...NO_ENTRIES, fresh: [FINDING] },
    });
    await finishScan(user);

    await user.click(continueButton());
    expect(screen.getByRole("heading", { name: S3_HEADING })).toBeTruthy();

    await user.click(continueButton());
    // S4, seeded with the project name the scan was started under.
    expect(
      (screen.getByLabelText("System name") as HTMLInputElement).value,
    ).toBe("checkout");

    await user.click(continueButton());
    // S5, showing the finding the scan sent back.
    expect(document.body.textContent).toContain(FINDING.file);
    expect(
      screen.queryByRole("button", { name: "Install the gate" }),
    ).toBeNull();

    await user.click(continueButton());
    // S6. Reached by four presses and no navigation.
    expect(
      screen.getByRole("button", { name: "Install the gate" }),
    ).toBeTruthy();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("creates the manifest from what was ratified, only when asked on the report", async () => {
    const user = userEvent.setup();
    const yaml = "system: Acme Checkout\nscope: checkout\n";
    stubFetch((url) =>
      url === "/api/projects/bootstrap"
        ? Response.json({
            files: [
              { path: ".architecture/manifest.yaml", contents: yaml },
              { path: ".architecture/arch-lint-baseline.json", contents: "{}" },
            ],
          })
        : scanReply({
            verdict: "pass",
            exitCode: 0,
            findings: { collected: true, ...NO_ENTRIES },
          }),
    );
    await finishScan(user);
    await user.click(continueButton());
    await user.click(continueButton());
    const system = screen.getByLabelText("System name");
    await user.clear(system);
    await user.type(system, "Acme Checkout");
    await user.click(continueButton());

    // On the report: the scan is still the only thing that was sent.
    expect(postCalls()).toHaveLength(1);

    await user.click(
      screen.getByRole("button", { name: "Create manifest.yaml" }),
    );
    const calls = postCalls();
    expect(calls).toHaveLength(2);
    const [url, init] = calls[1] as [string, RequestInit];
    expect(url).toBe("/api/projects/bootstrap");
    expect(JSON.parse(String(init.body))).toMatchObject({
      system: "Acme Checkout",
      contexts: [{ name: "orders", include: true }],
    });
    // The file from the reply, not the baseline beside it.
    expect(
      (await screen.findByLabelText("Contents of manifest.yaml")).textContent,
    ).toBe(yaml);
    expect(
      screen.getByRole("button", { name: "Download manifest.yaml" }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("rebuilds the manifest contexts after Back and an edited layout", async () => {
    const user = userEvent.setup();
    stubScan();
    await finishScan(user);
    await user.click(continueButton());
    await user.click(continueButton());
    await user.type(
      screen.getByLabelText("Description of orders"),
      "Takes orders",
    );

    // Back without an edit: the typed answers are still there.
    await user.click(
      screen.getByRole("button", { name: "Back to the layout" }),
    );
    await user.click(continueButton());
    expect(screen.getByDisplayValue("Takes orders")).toBeTruthy();
    expect(screen.queryByText(/The layout changed/)).toBeNull();

    // Back with an edit: the list follows the layout just confirmed.
    await user.click(
      screen.getByRole("button", { name: "Back to the layout" }),
    );
    const name = screen.getByDisplayValue("orders");
    await user.clear(name);
    await user.type(name, "purchasing");
    await user.click(continueButton());

    expect(
      (screen.getByLabelText("Name of context 1") as HTMLInputElement).value,
    ).toBe("purchasing");
    expect(screen.queryByDisplayValue("Takes orders")).toBeNull();
    expect(screen.getByText(/The layout changed/)).toBeTruthy();
  });

  it("keeps a typed reason while another finding is edited", async () => {
    const user = userEvent.setup();
    const other = { ...FINDING, file: "packages/orders/src/domain/line.ts" };
    stubScan({
      findings: { collected: true, ...NO_ENTRIES, fresh: [FINDING, other] },
    });
    await finishScan(user);
    await user.click(continueButton());
    await user.click(continueButton());
    await user.click(continueButton());

    for (const [file, reason] of [
      [FINDING.file, "predates adoption"],
      [other.file, "vendor code"],
    ]) {
      await user.click(
        screen.getByRole("checkbox", { name: new RegExp(file) }),
      );
      await user.type(
        screen.getByRole("textbox", { name: new RegExp(`${file}`) }),
        reason,
      );
    }

    expect(screen.getByDisplayValue("predates adoption")).toBeTruthy();
    expect(screen.getByDisplayValue("vendor code")).toBeTruthy();
  });

  it("skips the findings screen when the scan read the list and it is empty", async () => {
    const user = userEvent.setup();
    stubScan({
      verdict: "pass",
      exitCode: 0,
      findings: { collected: true, ...NO_ENTRIES },
    });
    await finishScan(user);
    await user.click(continueButton());
    await user.click(continueButton());
    await user.click(continueButton());

    expect(
      screen.getByRole("button", { name: "Install the gate" }),
    ).toBeTruthy();
  });

  it("offers no Continue when the layout was too large, and says why", async () => {
    const user = userEvent.setup();
    stubScan({
      layoutExcerpt: "contexts:\n  orders:\n    root: pack\n…",
      layoutTooLarge: true,
    });
    await finishScan(user);

    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(screen.getByText(/too large for this page/)).toBeTruthy();
  });

  it("says that there are too many findings, before and on the findings screen", async () => {
    const user = userEvent.setup();
    stubScan({
      findings: {
        collected: false,
        failureReason: "there are more than 500 findings",
        failureCode: "too-many",
        ...NO_ENTRIES,
      },
    });
    await finishScan(user);
    expect(
      screen.getByText(/more findings than this page can show/),
    ).toBeTruthy();

    await user.click(continueButton());
    await user.click(continueButton());
    await user.click(continueButton());

    expect(
      screen.getByRole("heading", { name: "Too many findings to review here" }),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/run the scan again/);
    expect((continueButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("stops at the findings screen when the scan sent no list, and says so beforehand", async () => {
    // An older CLI: DONE_RESULT has no `findings` key.
    const user = userEvent.setup();
    stubScan();
    await finishScan(user);
    expect(screen.getByText(/came back without a findings list/)).toBeTruthy();

    await user.click(continueButton());
    await user.click(continueButton());
    await user.click(continueButton());

    expect(document.body.textContent).toMatch(/not the same as a clean tree/);
    expect((continueButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it("walks back from findings to manifest to layout", async () => {
    const user = userEvent.setup();
    stubScan({
      findings: { collected: true, ...NO_ENTRIES, fresh: [FINDING] },
    });
    await finishScan(user);
    await user.click(continueButton());
    await user.click(continueButton());
    await user.click(continueButton());

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(
      (screen.getByLabelText("System name") as HTMLInputElement).value,
    ).toBe("checkout");

    // S4 renders its own Back in the column; the footer's leaves the flow.
    await user.click(
      screen.getByRole("button", { name: "Back to the layout" }),
    );
    expect(screen.getByRole("heading", { name: S3_HEADING })).toBeTruthy();
  });

  it("Back from the layout screen discards the scan and returns to the form", async () => {
    const user = userEvent.setup();
    stubScan();
    await finishScan(user);
    await user.click(continueButton());
    await user.click(screen.getByRole("button", { name: "Back" }));

    // The form, not a blank `tier_pick`, with what was typed still there.
    expect((screen.getByLabelText(FORM_LABEL) as HTMLInputElement).value).toBe(
      "acme/checkout",
    );
    const notice = screen.getByRole("status").textContent;
    expect(notice).toMatch(/scan was discarded/);
    expect(notice).toMatch(/counts against today's scan limit/);
    // Nothing was re-run on the user's behalf.
    expect(postCalls()).toHaveLength(1);
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("carries nothing ratified from a discarded scan into the next one", async () => {
    const user = userEvent.setup();
    const contexts = ["orders", "billing"];
    stubFetch(() => scanReply({}, contexts.shift()));
    await finishScan(user);

    // First scan: confirm a renamed layout, answer the manifest, then leave.
    await user.click(continueButton());
    const rename = screen.getByDisplayValue("orders");
    await user.clear(rename);
    await user.type(rename, "renamed");
    await user.click(continueButton());
    const system = screen.getByLabelText("System name");
    await user.clear(system);
    await user.type(system, "First System");
    await user.click(
      screen.getByRole("button", { name: "Back to the layout" }),
    );
    await user.click(screen.getByRole("button", { name: "Back" }));

    fireEvent.submit(formElement());
    await screen.findByRole("button", { name: "Back to import options" });
    await user.click(continueButton());

    // Second scan: its own package on the layout screen...
    expect(screen.getByDisplayValue("billing")).toBeTruthy();
    expect(screen.queryByDisplayValue("renamed")).toBeNull();

    // ...and its own answers once that layout is confirmed.
    await user.click(continueButton());
    expect(
      (screen.getByLabelText("Name of context 1") as HTMLInputElement).value,
    ).toBe("billing");
    expect(
      (screen.getByLabelText("System name") as HTMLInputElement).value,
    ).toBe("checkout");
    expect(postCalls()).toHaveLength(2);
  });
});
