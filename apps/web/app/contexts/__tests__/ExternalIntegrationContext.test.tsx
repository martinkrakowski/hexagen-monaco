import { afterEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";

const auth = vi.hoisted(() => ({
  session: { data: null, status: "unauthenticated" } as {
    data: { user: { canPublish?: boolean } } | null;
    status: string;
  },
  signIn: vi.fn(async () => {}),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => auth.session,
  signIn: auth.signIn,
}));

import {
  ExternalIntegrationProvider,
  useExternalIntegration,
} from "../ExternalIntegrationContext";

const wrapper = ({ children }: { children: ReactNode }) => (
  <ExternalIntegrationProvider>{children}</ExternalIntegrationProvider>
);
const integration = () =>
  renderHook(() => useExternalIntegration(), { wrapper }).result.current;

afterEach(() => {
  cleanup();
  auth.signIn.mockClear();
  auth.session = { data: null, status: "unauthenticated" };
});

describe("GitHub publish authorization", () => {
  it("authorizing publish asks for repository access and returns to this page", async () => {
    await integration().signIn();
    assert.deepEqual(auth.signIn.mock.calls, [
      [
        "github",
        { callbackUrl: window.location.href },
        { scope: "read:user user:email repo workflow" },
      ],
    ]);
  });
});

describe("canPublish", () => {
  it("is false when signed out", () => {
    assert.equal(integration().canPublish, false);
  });

  it("follows the session when signed in", () => {
    auth.session = {
      data: { user: { canPublish: false } },
      status: "authenticated",
    };
    assert.equal(integration().canPublish, false);
    auth.session = {
      data: { user: { canPublish: true } },
      status: "authenticated",
    };
    assert.equal(integration().canPublish, true);
  });
});
