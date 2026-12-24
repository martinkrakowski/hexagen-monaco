import type { NextRequest } from "next/server";

/**
 * Stand-in for `next-auth/jwt` in route tests that are not about the session:
 * the account is the `test-sub` cookie, or a new one for each request.
 */
export const TEST_SUB_COOKIE = "test-sub";

let accounts = 0;

export const signedInJwt = {
  getToken: async ({ req }: { req: NextRequest }) => ({
    sub: req.cookies.get(TEST_SUB_COOKIE)?.value ?? `account-${++accounts}`,
  }),
};
