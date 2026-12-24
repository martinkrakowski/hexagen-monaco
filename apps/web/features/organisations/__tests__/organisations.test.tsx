import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { login: "me", sub: "user-me" } },
    status: "authenticated",
  }),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import {
  createFakeOrgsApi,
  fakeMember,
  fakeOrg,
  type FakeOrg,
} from "../../../__tests__/support/fake-orgs-api";
import {
  getActiveTenantId,
  setActiveTenantId,
} from "../../../app/lib/active-tenant";
import { CreateOrganisationDialog } from "../../../app/account/organisations/CreateOrganisationDialog";
import { TenantProvider } from "../../../app/contexts/TenantContext";
import { OrganisationDetail } from "../OrganisationDetail";
import { OrganisationList } from "../OrganisationList";

let requests: string[];

function serve(orgs: FakeOrg[]) {
  const handle = createFakeOrgsApi(orgs);
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push(`${method} ${input}`);
    const { status, body } = handle(
      method,
      input,
      init?.body ? JSON.parse(init.body as string) : undefined,
    );
    return new Response(body ? JSON.stringify(body) : null, { status });
  });
  return orgs;
}

const acme = (...others: ReturnType<typeof fakeMember>[]) =>
  fakeOrg("acme", "Acme", [fakeMember("me", "owner"), ...others]);

async function openDetail() {
  render(
    <TenantProvider>
      <OrganisationDetail orgId="acme" />
    </TenantProvider>,
  );
  await screen.findByRole("heading", { name: "Acme" });
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const confirm = (name: string) =>
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name }),
  );
const lost = (whose: string) =>
  new RegExp(
    `${whose} team memberships.*${whose} editor workspaces, governance threads, brownfield drafts, canvas layouts and pending architecture proposals`,
  );
const says = (text: RegExp) =>
  assert.match(screen.getByRole("dialog").textContent ?? "", text);
const type = (label: RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const deleteByName = () => {
  click("Delete organisation");
  type(/to confirm/i, "Acme");
  confirm("Delete organisation");
};

beforeEach(() => {
  requests = [];
  setActiveTenantId(null);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  setActiveTenantId(null);
});

describe("organisation settings", () => {
  it("a user with one organisation creates a second and both are listed", async () => {
    serve([acme()]);
    render(
      <TenantProvider>
        <OrganisationList createDialog={CreateOrganisationDialog} />
      </TenantProvider>,
    );
    await screen.findByRole("link", { name: "Acme" });

    click("Create organisation");
    type(/organisation name/i, "Beta Labs");
    confirm("Create");

    await screen.findByRole("link", { name: "Beta Labs" });
    assert.ok(screen.getByRole("link", { name: "Acme" }));
    assert.equal(getActiveTenantId(), "beta-labs");
  });

  it("a member sees no admin actions", async () => {
    serve([
      fakeOrg("acme", "Acme", [
        fakeMember("me", "member"),
        fakeMember("ada", "owner"),
      ]),
    ]);
    await openDetail();

    assert.ok(button("Leave organisation"));
    assert.ok(screen.queryByRole("combobox") === null);
    assert.ok(screen.queryByLabelText("GitHub login") === null);
    assert.ok(
      screen.queryByRole("button", { name: /remove|delete|cancel/i }) === null,
    );
  });

  it("an invitation can be sent and then cancelled", async () => {
    const orgs = serve([acme()]);
    await openDetail();

    type(/github login/i, "grace");
    click("Invite");
    await screen.findByRole("button", {
      name: "Cancel invitation for grace",
    });
    assert.match(
      screen.getByRole("status").textContent ?? "",
      /They join the next time they sign in with GitHub\./,
    );

    click("Cancel invitation for grace");
    confirm("Cancel invitation");

    await screen.findByText("No pending invitations.");
    assert.ok(requests.includes("DELETE /api/orgs/acme/invites/grace"));
    assert.deepEqual(orgs[0].invites, []);
  });

  it("an admin sees logins and can change a role and remove a member", async () => {
    const orgs = serve([acme(fakeMember("ada", "member"))]);
    await openDetail();
    assert.ok(screen.queryByText("user-ada") === null);

    type(/role of ada/i, "owner");
    says(/ada will be able to manage members and delete/);
    assert.equal(orgs[0].members[1].role, "member");
    confirm("Cancel");
    type(/role of ada/i, "workspace_admin");
    confirm("Change role");
    await waitFor(() =>
      assert.equal(orgs[0].members[1].role, "workspace_admin"),
    );

    await waitFor(() =>
      assert.equal(button("Remove ada").hasAttribute("disabled"), false),
    );
    click("Remove ada");
    says(lost("their"));
    confirm("Remove member");
    await waitFor(() => assert.ok(screen.queryByText("ada") === null));
  });

  it("demoting yourself asks first, then removes the admin actions", async () => {
    const orgs = serve([acme(fakeMember("ada", "owner"))]);
    await openDetail();

    type(/role of me/i, "member");
    says(/You will no longer be able to manage this organisation/);
    assert.equal(orgs[0].members[0].role, "owner");
    confirm("Change role");

    await waitFor(() => assert.ok(screen.queryByRole("combobox") === null));
    assert.equal(orgs[0].members[0].role, "member");
  });

  it("delete is off until the name matches, then the personal space is active", async () => {
    const orgs = serve([acme()]);
    setActiveTenantId("acme");
    await openDetail();
    click("Delete organisation");

    const submit = () =>
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Delete organisation",
      });
    says(
      /every member's editor workspaces, governance threads, brownfield drafts and canvas layouts/,
    );
    says(
      /run history, teams and pending invitations, removes all members and revokes its project shares/,
    );
    assert.ok(submit().hasAttribute("disabled"));
    type(/to confirm/i, "acme");
    assert.ok(submit().hasAttribute("disabled"));
    type(/to confirm/i, "Acme");
    fireEvent.click(submit());

    await waitFor(() => assert.equal(getActiveTenantId(), null));
    assert.equal(orgs.length, 0);
  });

  it("delete with projects shows the count and deletes nothing", async () => {
    const orgs = serve([{ ...acme(), projects: 3 }]);
    await openDetail();
    deleteByName();

    const alert = await screen.findByRole("alert");
    assert.match(alert.textContent ?? "", /still owns 3 projects/);
    const link = screen.getByRole("link", { name: "View its projects" });
    assert.equal(link.getAttribute("href"), "/projects");
    assert.equal(orgs.length, 1);
    assert.equal(
      requests.filter((r) => r.startsWith("DELETE ")).length,
      1,
      "only the organisation delete was sent",
    );
  });

  it("after leaving, the personal space is active", async () => {
    const orgs = serve([acme(fakeMember("ada", "owner"))]);
    setActiveTenantId("acme");
    await openDetail();
    click("Leave organisation");
    says(lost("your"));
    confirm("Leave");

    await waitFor(() => assert.equal(getActiveTenantId(), null));
    assert.deepEqual(
      orgs[0].members.map((m) => m.login),
      ["ada"],
    );
  });

  it("the last admin who tries to leave gets the 409 message", async () => {
    const orgs = serve([acme(fakeMember("ada", "member"))]);
    setActiveTenantId("acme");
    await openDetail();
    click("Leave organisation");
    confirm("Leave");

    const alert = await screen.findByRole("alert");
    assert.equal(
      alert.textContent,
      "This org would be left with no owner. Promote another owner first.",
    );
    assert.equal(orgs[0].members.length, 2);
    assert.equal(getActiveTenantId(), "acme");
  });

  it("a refused request shows its reason and the list is loaded again", async () => {
    serve([acme(fakeMember("ada", "member"))]);
    await openDetail();
    const before = requests.filter(
      (r) => r === "GET /api/orgs/acme/members",
    ).length;

    type(/github login/i, "ada");
    click("Invite");

    const alert = await screen.findByRole("alert");
    assert.match(alert.textContent ?? "", /already a member/);
    await waitFor(() =>
      assert.ok(
        requests.filter((r) => r === "GET /api/orgs/acme/members").length >
          before,
      ),
    );
  });
});
