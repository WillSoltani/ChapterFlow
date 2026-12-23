import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { guardStub, installRouteHarness } from "@/tests/_lib/route-harness";
import { FakeTable, type FakeCommand } from "@/tests/_lib/fake-table";
import * as keys from "@/app/app/api/book/_lib/keys";
import type { ScenarioValidationResult } from "@/app/app/api/book/_lib/ai-service";

// POST …/scenarios against real rows. The route reviews the text before it
// stores anything, so the account can be deleted while a request is running;
// what it wanted to publish must then not appear.

const TABLE = "test-book-table";
const READER = "reader-1c9e";

const fake = {
  table: new FakeTable(),
  decision: "auto_approve" as ScenarioValidationResult["decision"],
  sideEffects: [] as string[],
};

const effect = (name: string) => async () => {
  fake.sideEffects.push(name);
  return { awarded: true };
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": {
    ddbDoc: {
      async send(command: FakeCommand) {
        // The daily submission counter; not what these tests are about.
        if (command.constructor.name === "UpdateCommand") return {};
        return fake.table.send(command);
      },
    },
  },
  "@/app/app/api/book/_lib/account-guard": guardStub({ sub: READER, email: "reader@example.test" }),
  "@/app/app/api/book/_lib/env": {
    getAppBaseUrl: async () => "https://app.chapterflow.ca",
    getBookTableName: async () => TABLE,
    getBookAnalyticsTableName: async () => null,
    getBookContentBucket: async () => "test-content-bucket",
  },
  "@/app/app/api/_lib/server-env": { getServerEnv: async () => "test-value" },
  "@/app/app/api/book/_lib/ensure-book-started": {
    ensureUserBookStarted: async () => ({}),
    applyStartDeviceCookie: (response: Response) => response,
  },
  "@/app/app/api/book/_lib/content-service": {
    getPublishedBookManifest: async () => ({ manifest: { title: "Book", chapters: [] } }),
  },
  "@/app/app/api/book/_lib/ai-service": {
    validateScenario: async () => ({ decision: fake.decision, reason: "reviewed", model: "test-model" }),
  },
  "@/app/app/api/book/_lib/ai-config": {
    coarseReason: (reason: string) => reason,
    getScenarioValidationModel: async () => "test-model",
    scenarioValidationUnavailable: () => ({ decision: "queue_for_review", reason: "", model: "test-model" }),
  },
  "@/app/app/api/book/_lib/cloudwatch-metrics": { putOpsMetric: effect("metric") },
  "@/app/app/api/book/_lib/notifications-repo": { createNotification: effect("notification") },
  "@/app/app/api/book/_lib/flow-points-repo": { awardFlowPoints: effect("points") },
  "@/app/app/api/book/_lib/analytics-repo": {},
});

let POST: (req: Request, ctx: { params: Promise<{ bookId: string; chapterNumber: string }> }) => Promise<Response>;

before(async () => {
  ({ POST } = await import("./route"));
});
after(() => harness.restore());
beforeEach(() => {
  fake.table = new FakeTable();
  fake.decision = "auto_approve";
  fake.sideEffects = [];
});

const submit = () =>
  POST(
    new Request("https://app.chapterflow.ca/app/api/book/me/books/book/chapters/1/scenarios", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.chapterflow.ca", host: "app.chapterflow.ca" },
      body: JSON.stringify({
        title: "A hard conversation",
        scenario: "Maya has to tell a colleague that the project they built together is ending.",
        whatToDo: "Name the decision first, then listen before explaining it.",
        whyItMatters: "People remember whether they were told plainly.",
        scope: "work",
      }),
    }),
    { params: Promise.resolve({ bookId: "book", chapterNumber: "1" }) },
  );

const deleteAccount = () => {
  fake.table.rows.clear();
  fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK: keys.accountStatusSk(), status: "deleted" });
};
const entities = () => [...fake.table.rows.values()].map((row) => row.entity).sort();

for (const [decision, extra] of [
  ["auto_approve", ["BOOK_SCENARIO_APPROVED"]],
  ["queue_for_review", ["BOOK_SCENARIO_MODERATION_QUEUE"]],
  ["auto_reject", []],
] as const) {
  test(`${decision}: the submission and its copies are stored together`, async () => {
    fake.decision = decision;
    assert.equal((await submit()).status, 200);
    assert.deepEqual(entities(), [...extra, "BOOK_SCENARIO_LOOKUP", "BOOK_USER_SCENARIO_SUBMISSION"].sort());
  });

  test(`${decision}: nothing is stored when the account is deleted while the request runs`, async () => {
    fake.decision = decision;
    // The latest possible moment: right before the write itself.
    fake.table.onCommand = (command) => {
      if (/Put|Transact/.test(command.constructor.name)) deleteAccount();
    };
    const res = await submit();
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, "account_deleted");
    assert.deepEqual([...fake.table.rows.values()].map((row) => row.SK), [keys.accountStatusSk()]);
    assert.deepEqual(fake.sideEffects, [], "no points and no notice for a deleted account");
  });
}

test("a conflict with a concurrent write is tried again", async () => {
  let writes = 0;
  fake.table.onCommand = (command) => {
    if (command.constructor.name !== "TransactWriteCommand") return;
    writes += 1;
    if (writes === 1) {
      throw Object.assign(new Error("conflict"), {
        name: "TransactionCanceledException",
        CancellationReasons: [{ Code: "TransactionConflict" }],
      });
    }
  };
  assert.equal((await submit()).status, 200);
  assert.equal(writes, 2);
});
