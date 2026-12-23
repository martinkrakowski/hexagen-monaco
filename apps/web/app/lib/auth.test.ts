import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// Importing the real authOptions (not a mock) is safe here: GITHUB_ID and
// GITHUB_SECRET default to "" in auth.ts, so no env is required at module
// load.
import { authOptions, persistGithubLogin } from "./auth";
import { PUBLISH_SCOPE, SIGN_IN_SCOPE } from "./github-scopes";

describe("authOptions GitHub provider", () => {
  it("keeps JWT sessions and a dedicated sign-in page", () => {
    assert.equal(authOptions.session?.strategy, "jwt");
    // Changed 2026-08-25 with the in-shell login screen (P-U2,
    // docs/planning/2026-08-25-login-onboarding-ui-plan.md). /auth/signin
    // still exists as a redirect; this pin is the canonical target.
    assert.equal(authOptions.pages?.signIn, "/login");
    assert.ok(authOptions.adapter);
  });
});

// GitHub sends the RFC 9207 `iss` parameter on the authorization response.
// openid-client's oauthCallback rejects it with "issuer must be configured on
// the issuer" unless the provider carries an issuer. These tests drive
// next-auth's real provider parsing and openidClient() helper, with the token
// endpoint pointed at a local server so nothing leaves the machine.
const GITHUB_ISSUER = "https://github.com/login/oauth";
const nodeRequire = createRequire(import.meta.url);
// next-auth's "exports" map hides core/lib, so load those internals by path.
// They are the exact modules the /callback route runs.
const nextAuthDir = dirname(nodeRequire.resolve("next-auth"));

describe("authOptions GitHub provider issuer (RFC 9207)", () => {
  let tokenServer: Server;
  let tokenUrl = "";

  beforeAll(async () => {
    tokenServer = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ access_token: "gho_test", token_type: "bearer" }),
      );
    });
    await new Promise<void>((resolve) =>
      tokenServer.listen(0, "127.0.0.1", resolve),
    );
    tokenUrl = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/token`;
  });
  afterAll(
    () =>
      new Promise<void>((resolve) => {
        tokenServer.close(() => resolve());
        // Drop any keep-alive sockets so close() can finish.
        tokenServer.closeAllConnections();
      }),
  );

  async function githubClient() {
    const parseProviders = nodeRequire(
      join(nextAuthDir, "core/lib/providers"),
    ).default;
    const { openidClient } = nodeRequire(
      join(nextAuthDir, "core/lib/oauth/client"),
    );
    const { provider } = parseProviders({
      providers: authOptions.providers,
      url: new URL("http://localhost:3000/api/auth"),
      providerId: "github",
    });
    // CI has no GITHUB_ID/GITHUB_SECRET, so supply placeholders.
    provider.clientId = "test-id";
    provider.clientSecret = "test-secret";
    provider.token = { ...provider.token, url: tokenUrl };
    return { provider, client: await openidClient({ provider }) };
  }

  it("carries the GitHub issuer through to the openid-client Issuer", async () => {
    const { provider, client } = await githubClient();
    assert.equal(provider.issuer, GITHUB_ISSUER);
    assert.equal(client.issuer.issuer, GITHUB_ISSUER);
  });

  it("accepts a callback that includes iss, instead of throwing 'issuer must be configured'", async () => {
    const { client } = await githubClient();
    const tokens = await client.oauthCallback(
      "http://localhost:3000/api/auth/callback/github",
      { code: "abc", state: "st", iss: GITHUB_ISSUER },
      { state: "st" },
    );
    assert.equal(tokens.access_token, "gho_test");
  });
});

// The requested scope is read from the URL next-auth itself builds for the
// sign-in redirect, so the provider default, the override by the client's
// `authorizationParams` and next-auth's merge of the two are all covered.
describe("requested GitHub scopes", () => {
  async function requestedScopes(query: Record<string, string>) {
    const parseProviders = nodeRequire(
      join(nextAuthDir, "core/lib/providers"),
    ).default;
    const getAuthorizationUrl = nodeRequire(
      join(nextAuthDir, "core/lib/oauth/authorization-url"),
    ).default;
    const { provider } = parseProviders({
      providers: authOptions.providers,
      url: new URL("http://localhost:3000/api/auth"),
      providerId: "github",
    });
    const { redirect } = await getAuthorizationUrl({
      options: {
        provider: {
          ...provider,
          clientId: "test-id",
          clientSecret: "test-secret",
          // The state cookie is not under test, and encoding it needs a secret.
          checks: ["none"],
        },
        logger: { debug: () => {} },
      },
      query,
    });
    const url = new URL(redirect);
    assert.equal(url.host, "github.com");
    return (url.searchParams.get("scope") ?? "").split(" ").sort();
  }

  it("sign-in asks for identity only", async () => {
    assert.deepEqual(await requestedScopes({}), ["read:user", "user:email"]);
    assert.equal(SIGN_IN_SCOPE, "read:user user:email");
  });

  it("publishing asks for repository and workflow access on top", async () => {
    assert.deepEqual(await requestedScopes({ scope: PUBLISH_SCOPE }), [
      "read:user",
      "repo",
      "user:email",
      "workflow",
    ]);
  });
});

describe("granted scopes on the token and the session", () => {
  const { jwt, session } = authOptions.callbacks ?? {};
  assert.ok(jwt && session);

  async function signedInWith(scope: string | undefined) {
    return jwt!({
      token: {},
      account: {
        provider: "github",
        type: "oauth",
        providerAccountId: "1",
        access_token: "gho_test",
        scope,
      },
      // No login and no user id, so the callback touches no store.
      profile: {},
    } as never);
  }
  async function sessionFor(token: unknown) {
    const result = await session!({
      session: { user: { name: "Ada" }, expires: "" },
      token,
    } as never);
    return result as { user: { canPublish?: boolean } };
  }

  it("records the scopes GitHub granted, and a sign-in grant cannot publish", async () => {
    const token = await signedInWith("read:user,user:email");
    assert.equal(token.githubScope, "read:user,user:email");
    assert.equal((await sessionFor(token)).user.canPublish, false);
  });

  it("a new sign-in without a reported scope cannot publish", async () => {
    const token = await signedInWith(undefined);
    assert.equal(token.githubScope, "");
    assert.equal((await sessionFor(token)).user.canPublish, false);
  });

  it("a publish grant can publish", async () => {
    const token = await signedInWith("read:user,repo,user:email,workflow");
    assert.equal((await sessionFor(token)).user.canPublish, true);
  });

  it("a session from before the scopes were recorded keeps publishing", async () => {
    const result = await sessionFor({ accessToken: "gho_test" });
    assert.equal(result.user.canPublish, true);
  });

  it("never puts the token or its scopes on the session", async () => {
    const token = await signedInWith("read:user,repo,user:email,workflow");
    const serialized = JSON.stringify(await sessionFor(token));
    assert.doesNotMatch(serialized, /gho_test|workflow/);
  });
});

describe("persistGithubLogin", () => {
  it("returns success when the repository write lands", async () => {
    const calls: Array<[string, string]> = [];
    const result = await persistGithubLogin("user-1", "Ada", {
      setLogin: async (id, login) => {
        calls.push([id, login]);
      },
      acceptInvites: async () => [],
    });
    assert.equal(result.success, true);
    assert.deepEqual(calls, [["user-1", "Ada"]]);
  });

  it("returns a failed Result when setGithubLogin rejects, so sign-in can continue", async () => {
    const result = await persistGithubLogin("user-1", "ada", {
      setLogin: async () => {
        throw new Error("UNIQUE constraint failed: users.github_login");
      },
      acceptInvites: async () => [],
    });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.match(result.error.message, /UNIQUE/);
    }
  });

  it("redeems invites AFTER the handle is stored, and reports the orgs joined", async () => {
    // Ordering is the assertion, not an incidental detail: acceptance keys off
    // the login, so a reversal would let a membership exist for a handle the
    // `users` row never recorded.
    const order: string[] = [];
    const result = await persistGithubLogin("user-1", "Ada", {
      setLogin: async () => {
        order.push("setLogin");
      },
      acceptInvites: async (id, login) => {
        order.push(`accept:${id}:${login}`);
        return ["org-acme"];
      },
    });
    assert.deepEqual(order, ["setLogin", "accept:user-1:Ada"]);
    assert.equal(result.success, true);
    if (result.success) assert.deepEqual(result.value, ["org-acme"]);
  });

  it("does not attempt acceptance when the handle write failed", async () => {
    // Otherwise a user whose login never persisted could still be joined to an
    // org by a stale invite, and nothing would record which handle did it.
    let accepted = false;
    const result = await persistGithubLogin("user-1", "ada", {
      setLogin: async () => {
        throw new Error("disk full");
      },
      acceptInvites: async () => {
        accepted = true;
        return ["org-acme"];
      },
    });
    assert.equal(result.success, false);
    assert.equal(accepted, false);
  });

  it("surfaces an acceptance failure as a failed Result, so sign-in still completes", async () => {
    const result = await persistGithubLogin("user-1", "ada", {
      setLogin: async () => {},
      acceptInvites: async () => {
        throw new Error("database is locked");
      },
    });
    assert.equal(result.success, false);
    if (!result.success) assert.match(result.error.message, /locked/);
  });
});
