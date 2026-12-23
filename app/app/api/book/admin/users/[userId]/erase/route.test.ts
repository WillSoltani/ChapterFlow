import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";
import { FakeTable, type FakeCommand } from "@/tests/_lib/fake-table";
import * as keys from "@/app/app/api/book/_lib/keys";

// POST admin/users/[userId]/erase: what the route does around the erasure. The
// follow-up rows are real rows; the erasure itself has its own tests.

const TABLE = "test-book-table";
const READER = "reader-1c9e";
const OTHER = "reader-77aa";

const fake = { table: new FakeTable(), partial: false, recentAuth: true };
const eraseUserData = makeSpy(async (..._args: unknown[]) => ({ partial: fake.partial, residualWarnings: [] }));

class AuthError extends Error {}

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": { ddbDoc: { send: (command: FakeCommand) => fake.table.send(command) } },
  "@/app/app/api/_lib/auth": {
    AuthError,
    requireRecentAuth: () => {
      if (!fake.recentAuth) throw new AuthError("REAUTH_REQUIRED");
    },
  },
  "@/app/app/api/_lib/server-env": { getServerEnv: async () => null },
  "@/app/app/api/book/_lib/admin-auth": guardStub({ sub: "admin-1", email: "admin@example.test" }),
  "@/app/app/api/book/_lib/env": {
    getAppBaseUrl: async () => "https://app.chapterflow.ca",
    getBookTableName: async () => TABLE,
    getBookAnalyticsTableName: async () => "test-analytics-table",
  },
  "@/app/app/api/book/_lib/account-erasure": { eraseUserData },
  "./account-erasure": { eraseUserData },
  "./cloudwatch-metrics": { putOpsMetric: async () => {} },
});

let POST: (req: Request, ctx: { params: Promise<{ userId: string }> }) => Promise<Response>;

before(async () => {
  ({ POST } = await import("./route"));
});
after(() => harness.restore());
beforeEach(() => {
  fake.table = new FakeTable();
  fake.partial = false;
  fake.recentAuth = true;
  eraseUserData.calls.length = 0;
  for (const [id, userId] of [["1", READER], ["2", READER], ["3", OTHER]] as const) {
    const createdAt = "2026-12-01T09:00:00.000Z";
    fake.table.put(TABLE, {
      PK: keys.opsFailurePk(),
      SK: keys.opsFailureSk(createdAt, id),
      id,
      kind: "account_erase",
      userId,
      createdAt,
    });
  }
});

const erase = (confirm = "ERASE") =>
  POST(
    new Request(`https://app.chapterflow.ca/app/api/book/admin/users/${READER}/erase`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.chapterflow.ca", host: "app.chapterflow.ca" },
      body: JSON.stringify({ confirm }),
    }),
    { params: Promise.resolve({ userId: READER }) },
  );
const followUps = () => [...fake.table.rows.values()].map((row) => row.userId);

test("a complete erasure removes the reader's follow-up rows and no others", async () => {
  assert.equal((await erase()).status, 200);
  assert.deepEqual(followUps(), [OTHER]);
});

test("a partial erasure keeps them and says that it is partial", async () => {
  fake.partial = true;
  const res = await erase();
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { result: { partial: boolean } }).result.partial, true);
  assert.deepEqual(followUps(), [READER, READER, OTHER]);
});

test("the erasure gets the reader, the admin and a deadline counted from the start of the request", async (t) => {
  const now = Date.parse("2026-12-01T10:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  await erase();
  assert.deepEqual(eraseUserData.calls, [
    [TABLE, "test-analytics-table", READER, "admin:admin-1", { deadlineAtMs: now + 30_000 }],
  ]);
});

test("without the confirmation or a recent sign-in nothing is erased", async () => {
  assert.equal((await erase("yes")).status, 400);
  fake.recentAuth = false;
  assert.equal((await erase()).status, 401);
  assert.equal(eraseUserData.calls.length, 0);
  assert.equal(followUps().length, 3);
});
