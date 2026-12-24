// Browser flow over mocked routes: the screens, not the server.
import { test, expect } from "@playwright/test";
import { encode } from "next-auth/jwt";
import {
  createFakeOrgsApi,
  fakeMember,
  fakeOrg,
  ME,
} from "../support/fake-orgs-api";

test.describe("Organisation settings @smoke", () => {
  test("create, invite, change role, leave, delete", async ({
    page,
    context,
  }) => {
    // The middleware wants a signed session cookie; the secret is the one
    // playwright.config.ts gives the dev server.
    await context.addCookies([
      {
        name: "next-auth.session-token",
        value: await encode({
          token: { sub: ME.userId, login: ME.login },
          secret: "e2e-only-not-a-secret",
        }),
        url: "http://localhost:3000",
      },
    ]);
    const handle = createFakeOrgsApi([
      fakeOrg("acme", "Acme", [
        fakeMember("me", "owner"),
        fakeMember("ada", "owner"),
        fakeMember("linus", "member"),
      ]),
    ]);
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({
        json: {
          user: { login: ME.login, sub: ME.userId },
          expires: "2099-01-01T00:00:00.000Z",
        },
      }),
    );
    await page.route(/\/api\/orgs(\/.*)?$/, async (route) => {
      const request = route.request();
      const { status, body } = handle(
        request.method(),
        new URL(request.url()).pathname,
        request.postDataJSON(),
      );
      await route.fulfill({ status, json: body });
    });
    const dialog = page.getByRole("dialog");

    await page.goto("/account/organisations");
    await page.getByRole("button", { name: "Create organisation" }).click();
    await dialog.getByLabel("Organisation name").fill("Beta Labs");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("link", { name: "Beta Labs" })).toBeVisible();

    await page.getByRole("link", { name: "Acme" }).click();
    await page.getByLabel("GitHub login").fill("grace");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await page
      .getByRole("button", { name: "Cancel invitation for grace" })
      .click();
    await dialog.getByRole("button", { name: "Cancel invitation" }).click();
    await expect(page.getByText("No pending invitations.")).toBeVisible();

    await page.getByLabel("Role of linus").selectOption("workspace_admin");
    await expect(page.getByLabel("Role of linus")).toHaveValue(
      "workspace_admin",
    );

    // Leave, with the keyboard
    await page
      .getByRole("button", { name: "Leave organisation" })
      .press("Enter");
    await dialog.getByRole("button", { name: "Leave" }).press("Enter");
    await expect(page).toHaveURL(/\/account\/organisations$/);
    await expect(page.getByRole("link", { name: "Acme" })).toHaveCount(0);

    await page.getByRole("link", { name: "Beta Labs" }).click();
    await page.getByRole("button", { name: "Delete organisation" }).click();
    await dialog.getByLabel(/to confirm/).fill("Beta Labs");
    await dialog.getByRole("button", { name: "Delete organisation" }).click();
    await expect(
      page.getByText("You do not belong to an organisation yet."),
    ).toBeVisible();
  });
});
