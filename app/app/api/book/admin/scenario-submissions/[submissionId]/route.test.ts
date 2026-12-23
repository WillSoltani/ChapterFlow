import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { guardStub, installRouteHarness } from "@/tests/_lib/route-harness";
import { FakeTable, type FakeCommand } from "@/tests/_lib/fake-table";
import * as keys from "@/app/app/api/book/_lib/keys";

// PATCH admin/scenario-submissions/[submissionId] against real rows. The author
// can delete the account while an admin decides, and a decision must neither
// publish nor bring back what the deletion removed.

const TABLE = "test-book-table";
const READER = "reader-1c9e";
const CREATED = "2026-11-01T10:00:00.000Z";

const fake = { table: new FakeTable(), sideEffects: [] as string[] };
const effect = (name: string) => async () => {
  fake.sideEffects.push(name);
  return { awarded: true, reversed: true, pointsDeducted: 0 };
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": { ddbDoc: { send: (command: FakeCommand) => fake.table.send(command) } },
  "@/app/app/api/_lib/server-env": { getServerEnv: async () => null },
  "@/app/app/api/book/_lib/admin-auth": guardStub({ sub: "admin-1", email: "admin@example.test" }),
  "@/app/app/api/book/_lib/env": {
    getAppBaseUrl: async () => "https://app.chapterflow.ca",
    getBookTableName: async () => TABLE,
    getBookAnalyticsTableName: async () => null,
  },
  "@/app/app/api/book/_lib/notifications-repo": { createNotification: effect("notification") },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints: effect("points"),
    reverseFlowPointsAward: effect("reversal"),
  },
  "@/app/app/api/book/_lib/analytics-repo": {},
});

let PATCH: (req: Request, ctx: { params: Promise<{ submissionId: string }> }) => Promise<Response>;

before(async () => {
  ({ PATCH } = await import("./route"));
});
after(() => harness.restore());

const seed = (status: "pending" | "approved") => {
  const shared = { userId: READER, submissionId: "s1", bookId: "book", chapterNumber: 1, status, createdAt: CREATED };
  const text = { title: "T", scenario: "S", whatToDo: "W", whyItMatters: "Y", scope: "work" };
  const put = (row: Record<string, unknown> & { PK: string; SK: string }) => fake.table.put(TABLE, row);
  put({ PK: keys.bookUserPk(READER), SK: keys.scenarioSubmissionSk("book", 1, "s1"), ...shared, ...text, pointsAwarded: 60 });
  put({
    PK: keys.scenarioLookupPk("s1"),
    SK: keys.scenarioLookupSk(),
    ...shared,
    pointsAwarded: 60,
    ...(status === "pending" ? { queuedAt: CREATED } : { approvedAt: CREATED }),
  });
  if (status === "pending") put({ PK: keys.scenarioModerationPk("PENDING"), SK: keys.scenarioModerationSk(CREATED, "s1"), ...shared });
  else put({ PK: keys.approvedScenarioPk("book", 1), SK: keys.approvedScenarioSk(CREATED, "s1"), ...shared, ...text });
};
beforeEach(() => {
  fake.table = new FakeTable();
  fake.sideEffects = [];
  seed("pending");
});

const decide = async (status: "approved" | "rejected") => {
  const res = await PATCH(
    new Request("https://app.chapterflow.ca/app/api/book/admin/scenario-submissions/s1", {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "https://app.chapterflow.ca", host: "app.chapterflow.ca" },
      body: JSON.stringify({ status }),
    }),
    { params: Promise.resolve({ submissionId: "s1" }) },
  );
  return { status: res.status, code: ((await res.json()) as { error?: { code: string } }).error?.code };
};

const partition = (PK: string) => [...fake.table.rows.values()].filter((row) => row.PK === PK);
const published = () => partition(keys.approvedScenarioPk("book", 1));
const queued = () => partition(keys.scenarioModerationPk("PENDING"));
const closeAccount = () =>
  fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK: keys.accountStatusSk(), status: "deleted" });
const beforeTheWrite = (step: () => void) => {
  fake.table.onCommand = (command) => {
    if (/Put|Transact/.test(command.constructor.name)) step();
  };
};

test("an approval publishes the scenario and clears the queue", async () => {
  assert.deepEqual(await decide("approved"), { status: 200, code: undefined });
  assert.equal(published().length, 1);
  assert.equal(queued().length, 0);
  assert.equal(partition(keys.scenarioLookupPk("s1"))[0]?.status, "approved");
  assert.ok(fake.sideEffects.includes("points"));
});

for (const decision of ["approved", "rejected"] as const) {
  test(`${decision}: nothing comes back when the account is erased just before the write`, async () => {
    beforeTheWrite(() => {
      fake.table.rows.clear();
      closeAccount();
    });
    assert.deepEqual(await decide(decision), { status: 404, code: "not_found" });
    assert.deepEqual([...fake.table.rows.values()].map((row) => row.SK), [keys.accountStatusSk()]);
    assert.deepEqual(fake.sideEffects, []);
  });
}

test("an approval is refused as soon as the account is closed, even while its rows are still there", async () => {
  // The erasure empties the published partitions before the user's own rows, so
  // the submission can still exist at this point.
  beforeTheWrite(closeAccount);
  assert.deepEqual(await decide("approved"), { status: 409, code: "author_account_deleted" });
  assert.equal(published().length, 0);
  assert.equal(queued().length, 1, "left for the erasure, or for a rejection");
  assert.deepEqual(fake.sideEffects, []);
});

test("a published scenario of a closed account can still be taken down", async () => {
  fake.table = new FakeTable();
  seed("approved");
  closeAccount();
  assert.equal((await decide("rejected")).status, 200);
  assert.equal(published().length, 0);
  assert.equal(partition(keys.scenarioLookupPk("s1"))[0]?.status, "rejected");
});
