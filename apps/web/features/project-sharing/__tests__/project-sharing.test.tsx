import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShareDialog } from "../ShareDialog";
import {
  HttpSavedProjectsAdapter,
  type ProjectSharing,
} from "../../../app/lib/adapters/http-saved-projects.adapter";

const OWNER: ProjectSharing = {
  ownerId: "owner-1",
  canShare: true,
  canRevokeShare: true,
};
const SHARES_URL = "/api/tenants/owner-1/projects/p1/shares";

let requests: string[];
let shares: unknown[];

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  requests = [];
  shares = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push(`${method} ${input}`);
    if (method === "POST") {
      return new Response(JSON.stringify({ message: "No such handle" }), {
        status: 404,
      });
    }
    if (method === "DELETE") shares = [];
    return new Response(JSON.stringify({ shares }), { status: 200 });
  });
});

afterEach(() => vi.unstubAllGlobals());

const open = (sharing: ProjectSharing = OWNER) =>
  render(
    <ShareDialog
      projectId="p1"
      projectName="Atlas"
      sharing={sharing}
      onClose={() => {}}
    />,
  );

const teamShare = {
  granteeType: "team",
  granteeId: "t1",
  role: "write",
  handle: "@acme/core",
};

describe("share dialog", () => {
  it("lists who has access and stops sharing only after a confirm", async () => {
    shares = [teamShare];
    open();
    await screen.findByText("@acme/core");

    fireEvent.click(
      screen.getByRole("button", { name: "Stop sharing with @acme/core" }),
    );
    assert.equal(requests.filter((r) => r.startsWith("DELETE")).length, 0);

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Not shared yet.");
    assert.ok(requests.includes(`DELETE ${SHARES_URL}/team/t1`));
  });

  it("an admin who may only revoke sees no add form", async () => {
    shares = [teamShare];
    open({ ...OWNER, canShare: false });
    await screen.findByText("@acme/core");

    assert.equal(screen.queryByLabelText("Handle"), null);
    assert.equal(screen.queryByRole("button", { name: "Share" }), null);
    assert.ok(screen.getByRole("button", { name: /Stop sharing with/ }));
  });

  it("an unknown handle and an invalid one show the same message", async () => {
    open();
    await screen.findByText("Not shared yet.");

    const messages: (string | null)[] = [];
    for (const handle of ["@nobody", "not a handle"]) {
      const posts = () => requests.filter((r) => r.startsWith("POST")).length;
      const before = posts();
      fireEvent.change(screen.getByLabelText("Handle"), {
        target: { value: handle },
      });
      fireEvent.click(screen.getByRole("button", { name: "Share" }));
      await waitFor(() => assert.equal(posts(), before + 1));
      messages.push((await screen.findByRole("alert")).textContent);
    }
    assert.deepEqual(messages, ["No such handle", "No such handle"]);
  });
});

describe("sharing rights from the project list response", () => {
  it("offers sharing only where the server says so", async () => {
    const adapter = new HttpSavedProjectsAdapter(
      async () =>
        new Response(
          JSON.stringify({
            projects: [],
            ownerId: "owner-1",
            can: {
              mine: { share: true, revokeShare: true },
              admin: { share: false, revokeShare: true },
              member: { share: false, revokeShare: false },
            },
          }),
          { status: 200 },
        ),
      () => null,
    );
    await adapter.loadProjects();

    assert.deepEqual(adapter.projectSharing("mine"), OWNER);
    assert.equal(adapter.projectSharing("admin")?.canShare, false);
    assert.equal(adapter.projectSharing("member"), null);
    assert.equal(adapter.projectSharing("absent"), null);
  });
});
