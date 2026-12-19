import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

// W1-BE-INFRA-IAP, CR2-third-party-extensions-policy-03 (invariant 8, target I):
// an admin segment send is COMMERCIAL, so the route marks every notification it
// creates as promotional. The push-channel decision itself (marketingPush ===
// true, absent = not opted in) is pinned in push-fanout-core.test.ts and, end
// to end through createNotification, in notifications-repo-push.test.ts. This
// file pins the seam: the flag reaches createNotification, and the response
// shape `{targetedCount, sent, failed, skipped, dispatchId}` is unchanged
// (route.ts `bookOk({...})`, unchanged by this package).

const guard = guardStub({ sub: "admin-1", email: "admin@test", groups: ["book-admins"] });
class StubAuthError extends Error {}

const envStub = {
  getBookTableName: async () => "book-table-test",
  getBookAnalyticsTableName: async () => "book-analytics-test",
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const users = [
  { userId: "u-1", email: "u1@test" },
  { userId: "u-2", email: null },
];

const createNotification = makeSpy(async (_table: string, _params: Record<string, unknown>) => ({
  created: true,
  emailSent: false,
  pushSent: false,
}));

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/admin-auth": { requireAdminUser: guard.requireAdminUser },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/admin-segments-repo": {
    checkpointBulkNotifyAudit: async () => {},
    claimSegmentNotifyDedup: async () => "claimed",
    getSegment: async () => ({ segmentId: "seg-1", filters: [] }),
    releaseSegmentNotifyDedup: async () => {},
  },
  "@/app/app/api/book/_lib/notifications-repo": { createNotification },
  "@/app/app/api/book/_lib/admin-metrics": { buildSegmentUsers: async () => users },
  "@/app/app/api/book/_lib/segment-engine": { runSegment: () => users },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  createNotification.calls.length = 0;
});

after(() => {
  harness.restore();
});

function request(body: Record<string, unknown>): Request {
  return new Request("https://app.chapterflow.ca/app/api/book/admin/segments/seg-1/notify", {
    method: "POST",
    headers: { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const ctx = { params: Promise.resolve({ segmentId: "seg-1" }) };

test("I: every admin segment notification reaches createNotification flagged promotional", async () => {
  const res = await POST(request({ title: "New books", message: "Check out this week's picks", dispatchId: "d-1" }), ctx);
  assert.equal(res.status, 200);
  assert.equal(guard.requireAdminUser.calls.length, 1);
  assert.equal(createNotification.calls.length, users.length);
  for (const [table, params] of createNotification.calls) {
    assert.equal(table, "book-table-test");
    assert.equal(params.promotional, true, "the admin segment send must mark its push as promotional");
    assert.equal(params.actorUserId, undefined, "an admin broadcast carries no blockable actor");
    assert.deepEqual(params.metadata, { source: "admin_segment", segmentId: "seg-1", dispatchId: "d-1" });
  }
});

test("the response shape is unchanged: {targetedCount, sent, failed, skipped, dispatchId}", async () => {
  const res = await POST(request({ title: "t", message: "m", dispatchId: "d-2" }), ctx);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { targetedCount: 2, sent: 2, failed: 0, skipped: 0, dispatchId: "d-2" });
});

test("non-admin -> 403 and nothing is created", async () => {
  guard.setError(new BookApiError(403, "forbidden", "Admin access is required."));
  const res = await POST(request({ title: "t", message: "m" }), ctx);
  assert.equal(res.status, 403);
  assert.equal(createNotification.calls.length, 0);
});
