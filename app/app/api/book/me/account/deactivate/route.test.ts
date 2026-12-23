import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";

let status: string | null = null;
const statusWrites: string[] = [];

const harness = installRouteHarness({
  "@/app/app/api/_lib/auth": {
    AuthError: class AuthError extends Error {},
    requireUser: async () => ({ sub: "reader" }),
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "TestTable" },
  "@/app/app/api/book/_lib/repo": {
    getAccountStatus: async () => (status ? { status } : null),
    getUserEntitlement: async () => null,
    setAccountStatus: async (_table: string, _user: string, next: string) => {
      statusWrites.push(next);
    },
  },
  "@/app/app/api/book/_lib/stripe-service": {
    getStripeClient: async () => assert.fail("no subscription to cancel"),
  },
  "@/app/app/api/book/_lib/ops-failure-repo": {
    captureStripeCancelFailure: async () => {},
    recordOpsFailure: async () => {},
  },
  "@/app/app/api/book/_lib/cognito-admin": { revokeUserSessions: async () => {} },
});

let POST: (req: Request) => Promise<Response>;
before(async () => {
  ({ POST } = await import("./route"));
});
after(() => harness.restore());

const deactivate = () =>
  POST(
    new Request("https://app.chapterflow.ca/app/api/book/me/account/deactivate", {
      method: "POST",
      headers: { origin: "https://app.chapterflow.ca", host: "app.chapterflow.ca" },
    }),
  );

test("a deleted account cannot be turned into a deactivated one", async () => {
  status = "deleted";
  const res = await deactivate();
  assert.equal(res.status, 200);
  assert.deepEqual(statusWrites, []);
});

test("an active account is deactivated", async () => {
  status = null;
  const res = await deactivate();
  assert.equal(res.status, 200);
  assert.deepEqual(statusWrites, ["deactivated"]);
});
