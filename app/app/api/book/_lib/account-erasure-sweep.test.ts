import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";
import { FakeTable, type FakeCommand } from "@/tests/_lib/fake-table";
import type { ErasureResult, EraseOptions } from "./account-erasure";
import type { AppleRevokeOutcome } from "./apple-auth-core";
import * as keys from "./keys";
import {
  buildAppleTransactionPointer,
  buildReferralCodePointer,
  buildRiskEventPointer,
} from "./erasure-pointers-core";

// The whole erasure against real rows: what goes, what stays, and that a stop, a
// repeat or a second erasure at any point never leaves a row that nothing leads
// to any more.

const TABLE = "test-book-table";
const ANALYTICS = "test-analytics-table";
const READER = "reader-1c9e";
const OTHER = "other-77aa";
const PARTNER = "partner-44bb";
const CUSTOMER = "cus_reader";
const MAP_PK = keys.stripeCustomerPk(CUSTOMER);

const fake = {
  table: new FakeTable(),
  stripeCustomerExists: true,
  stripeFails: false,
  cognitoUserExists: true,
  /** Called while the Cognito user is being deleted (a write that lands late). */
  onCognitoDelete: null as (() => void) | null,
  appleOutcomes: [] as AppleRevokeOutcome[],
  appleCalls: 0,
  /** Once true, no outside call has any effect any more: the function stopped. */
  stopped: false,
};

const stopped = () => Object.assign(new Error("function stopped"), { name: "Stopped" });

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": {
    ddbDoc: { send: (command: FakeCommand) => fake.table.send(command) },
    s3: {
      async send() {
        if (fake.stopped) throw stopped();
        return { IsTruncated: false };
      },
    },
  },
  "@/app/app/api/_lib/server-env": {
    async getServerEnv(name: string) {
      if (name === "COGNITO_USER_POOL_ID") return "test-pool";
      if (name === "EMAIL_UNSUBSCRIBE_SECRET") return "test-secret";
      return null;
    },
  },
  "./env": { getBookContentBucket: async () => "test-content-bucket" },
  "./cognito-admin": {
    getCognitoClient: () => ({
      async send(command: FakeCommand) {
        if (fake.stopped) throw stopped();
        if (command.constructor.name === "ListUsersCommand") {
          return { Users: fake.cognitoUserExists ? [{ Username: "reader" }] : [] };
        }
        fake.onCognitoDelete?.();
        fake.cognitoUserExists = false;
        return {};
      },
    }),
  },
  "./apple-auth": {
    async revokeAppleIdentityOnDelete(): Promise<AppleRevokeOutcome> {
      if (fake.stopped) return { status: "failed", attempts: 1, error: "stopped" };
      fake.appleCalls += 1;
      return fake.appleOutcomes.shift() ?? { status: "revoked", attempts: 1 };
    },
  },
  "./stripe-service": {
    getStripeClient: async () => ({
      customers: {
        async del() {
          if (fake.stopped) throw stopped();
          if (fake.stripeFails) throw Object.assign(new Error("Stripe is down"), { code: "api_error" });
          if (!fake.stripeCustomerExists) {
            throw Object.assign(new Error("No such customer"), { code: "resource_missing" });
          }
          fake.stripeCustomerExists = false;
        },
      },
    }),
  },
  "./repo": {
    async setAccountStatus(tableName: string, userId: string, status: string, opts: Record<string, unknown>) {
      await fake.table.send({
        constructor: { name: "PutCommand" },
        input: {
          TableName: tableName,
          Item: { PK: keys.bookUserPk(userId), SK: keys.accountStatusSk(), status, statusReason: opts.statusReason },
        },
      });
    },
  },
  "./ops-failure-repo": { recordOpsFailure: async () => null },
  "./cloudwatch-metrics": { putOpsMetric: async () => {} },
  "@/lib/logging/logger": { logger: { info() {}, warn() {}, error() {} } },
});

let eraseUserData: (
  tableName: string,
  analyticsTable: string | undefined,
  userId: string,
  erasedBy: string,
  opts?: EraseOptions,
) => Promise<ErasureResult>;

before(async () => {
  ({ eraseUserData } = await import("./account-erasure"));
});
after(() => harness.restore());
beforeEach(() => {
  fake.table = new FakeTable();
  fake.stripeCustomerExists = true;
  fake.stripeFails = false;
  fake.cognitoUserExists = true;
  fake.onCognitoDelete = null;
  fake.appleOutcomes = [];
  fake.appleCalls = 0;
  fake.stopped = false;
});

const put = (row: Record<string, unknown> & { PK: string; SK: string }) => fake.table.put(TABLE, row);
const userRow = (SK: string, extra: Record<string, unknown> = {}) =>
  put({ PK: keys.bookUserPk(READER), SK, userId: READER, ...extra });

/** One scenario with every row the submit and approve routes write for it. */
function putScenario(
  userId: string,
  id: string,
  status: "pending" | "approved",
  bookId = "book#with-hash",
  chapter = 3,
) {
  const createdAt = "2026-11-01T10:00:00.000Z";
  // An approval by a moderator is stamped later than the submission.
  const approvedAt = "2026-11-02T09:00:00.000Z";
  const text = { title: "A hard talk", scenario: "What happened to me at work", userId, submissionId: id };
  put({
    PK: keys.bookUserPk(userId),
    SK: keys.scenarioSubmissionSk(bookId, chapter, id),
    entity: "BOOK_USER_SCENARIO_SUBMISSION",
    createdAt,
    status,
    ...text,
  });
  put({ PK: keys.scenarioLookupPk(id), SK: keys.scenarioLookupSk(), userId, status });
  if (status === "pending") {
    put({
      PK: keys.scenarioModerationPk("PENDING"),
      SK: keys.scenarioModerationSk(createdAt, id),
      userEmail: `${userId}@example.test`,
      ...text,
    });
  } else {
    put({
      PK: keys.approvedScenarioPk(bookId, chapter),
      SK: keys.approvedScenarioSk(approvedAt, id),
      approvedAt,
      ...text,
    });
  }
}

/** An account with every kind of row that lives outside the reader's partition. */
function seedAccount() {
  userRow("PROFILE", { displayName: "Ada" });
  userRow(keys.entitlementSk(), { plan: "PRO", stripeCustomerId: CUSTOMER });
  put({ PK: MAP_PK, SK: keys.stripeCustomerSk(), userId: READER });
  for (const trialEnd of [1_790_000_000, 1_795_000_000]) {
    put({ PK: keys.trialEndingEmailPk(CUSTOMER), SK: keys.trialEndingEmailSk(trialEnd), customerId: CUSTOMER });
  }

  userRow(keys.quizStateSk("book#with-hash", 3));
  put({ PK: keys.quizAttemptPk(READER, "book#with-hash", 3), SK: "ATTEMPT#1", userId: READER });
  put({ PK: keys.quizAttemptPk(READER, "book#with-hash", 3), SK: "ATTEMPT#2", userId: READER });

  putScenario(READER, "sub-approved", "approved");
  putScenario(READER, "sub-pending", "pending");
  putScenario(OTHER, "sub-other", "approved");

  const apple = buildAppleTransactionPointer(READER, "txn-1");
  put(apple);
  put({ PK: apple.targetPK, SK: apple.targetSK, userId: READER });
  const referral = buildReferralCodePointer(READER, "CODE1");
  put(referral);
  put({ PK: referral.targetPK, SK: referral.targetSK, userId: READER });
  const risk = buildRiskEventPointer({
    userId: READER,
    scope: "device",
    fingerprint: "hash",
    createdAt: "2026-11-01T10:00:00.000Z",
    eventType: "free_unlock_granted",
  });
  put(risk);
  put({ PK: risk.targetPK, SK: risk.targetSK, userId: READER });

  userRow(keys.pairActiveSk(), { partnerId: PARTNER, status: "active" });
  put({
    PK: keys.bookUserPk(PARTNER),
    SK: keys.pairActiveSk(),
    userId: PARTNER,
    partnerId: READER,
    status: "active",
  });

  fake.table.put(ANALYTICS, { PK: `USER#${READER}`, SK: "SNAPSHOT", userId: READER });
  fake.table.put(ANALYTICS, { PK: `USER#${READER}`, SK: "EVENT#1", userId: READER });
}

/** Rows that are about the reader but must outlive the account. */
function seedKeptRecords() {
  put({ PK: "BOOKMODERATION#RECEIVED", SK: "2026-11-01#report", reporterUserId: READER, targetUserId: OTHER });
  put({ PK: "BOOKMODERATION#RECEIVED", SK: "2026-11-02#report", reporterUserId: OTHER, targetUserId: READER });
  put({ PK: keys.billingEventPk(), SK: "2026-11-01#refund", userId: READER, amountCents: 500 });
}

/** What still names the reader or their Stripe customer, apart from the tombstone and the kept records. */
function leftovers() {
  return [...new Set([...fake.table.mentioning(READER), ...fake.table.mentioning(CUSTOMER)])]
    .filter((row) => row.SK !== keys.accountStatusSk())
    .filter((row) => !row.PK.startsWith("BOOKMODERATION#") && row.PK !== keys.billingEventPk())
    .map((row) => `${row.PK} | ${row.SK}`);
}

const erase = (opts?: EraseOptions) => eraseUserData(TABLE, ANALYTICS, READER, "self", opts);

test("a reader's scenarios go with the account and other readers' scenarios stay", async () => {
  seedAccount();
  const result = await erase();

  assert.deepEqual(leftovers(), []);
  assert.equal(result.partial, false);
  assert.ok(result.scenarioItemsDeleted >= 4, "two lookups, one queue row, one published row");
  assert.ok(fake.table.get(TABLE, keys.scenarioLookupPk("sub-other"), keys.scenarioLookupSk()));
  assert.equal(
    fake.table.mentioning("sub-other").length,
    3,
    "the other reader keeps the submission, its lookup and the published text",
  );
});

test("the partner's active pair with the erased reader is released, a newer pair is not", async () => {
  seedAccount();
  await erase();
  assert.equal(fake.table.get(TABLE, keys.bookUserPk(PARTNER), keys.pairActiveSk()), undefined);

  seedAccount();
  put({ PK: keys.bookUserPk(PARTNER), SK: keys.pairActiveSk(), userId: PARTNER, partnerId: OTHER });
  const result = await erase();
  assert.equal(result.partial, false);
  assert.equal(fake.table.get(TABLE, keys.bookUserPk(PARTNER), keys.pairActiveSk())?.partnerId, OTHER);
});

test("reports against the reader, reports by the reader and billing events are kept", async () => {
  seedAccount();
  seedKeptRecords();
  await erase();
  assert.equal(fake.table.mentioning("BOOKMODERATION#").length, 2);
  assert.equal([...fake.table.rows.values()].filter((row) => row.PK === keys.billingEventPk()).length, 1);
});

test("the permanent erasure log holds neither the user id nor the Stripe customer id", async () => {
  seedAccount();
  fake.table.refuseDelete = (key) => key.PK.startsWith("QUIZATTEMPT#");
  fake.stripeFails = true;
  const result = await erase();
  assert.equal(result.partial, true);
  const log = [...fake.table.rows.values()].filter((row) => row.PK === keys.erasureLogPk());
  assert.equal(log.length, 1);
  assert.ok(!JSON.stringify(log).includes(READER));
  assert.ok(!JSON.stringify(log).includes(CUSTOMER));
});

const OUTSIDE_TARGETS: [string, (pk: string) => boolean][] = [
  ["a published scenario", (pk) => pk.startsWith("BOOKSCENARIO#APPROVED#")],
  ["a scenario in the moderation queue", (pk) => pk === keys.scenarioModerationPk("PENDING")],
  ["a scenario lookup", (pk) => pk.startsWith("BOOKSCENARIO#LOOKUP#")],
  ["a quiz attempt", (pk) => pk.startsWith("QUIZATTEMPT#")],
  ["the mark of a trial email", (pk) => pk === keys.trialEndingEmailPk(CUSTOMER)],
  ["a purchase map", (pk) => pk.startsWith("APPLETXN#") || pk.includes("APPLE")],
];
for (const [name, matches] of OUTSIDE_TARGETS) {
  test(`when ${name} cannot be deleted the reader's rows stay, and a repeat finishes`, async () => {
    seedAccount();
    const before = [...fake.table.rows.values()].filter((row) => row.PK === keys.bookUserPk(READER)).length;
    fake.table.refuseDelete = (key) => matches(key.PK);
    const first = await erase();
    assert.equal(first.partial, true);
    assert.ok(first.unprocessedItems > 0);
    const kept = [...fake.table.rows.values()].filter((row) => row.PK === keys.bookUserPk(READER));
    assert.equal(kept.length, before + 1, "every row of the reader plus the deleted-account row");
    const tombstone = fake.table.get(TABLE, keys.bookUserPk(READER), keys.accountStatusSk());
    assert.equal(tombstone?.ttl, undefined, "the deleted status does not expire while rows remain");

    fake.table.refuseDelete = () => false;
    const second = await erase();
    assert.equal(second.partial, false);
    assert.deepEqual(leftovers(), []);
  });
}

test("a Stripe failure keeps only the rows that lead to the customer, and a repeat finishes", async () => {
  seedAccount();
  fake.stripeFails = true;
  const first = await erase();
  assert.equal(first.stripeCustomer, "failed");
  assert.equal(first.partial, true);
  assert.deepEqual(leftovers().sort(), [
    `${MAP_PK} | ${keys.stripeCustomerSk()}`,
    `${keys.trialEndingEmailPk(CUSTOMER)} | ${keys.trialEndingEmailSk(1_790_000_000)}`,
    `${keys.trialEndingEmailPk(CUSTOMER)} | ${keys.trialEndingEmailSk(1_795_000_000)}`,
    `${keys.bookUserPk(READER)} | ${keys.entitlementSk()}`,
  ].sort());

  fake.stripeFails = false;
  const second = await erase();
  assert.equal(second.stripeCustomer, "deleted");
  assert.equal(second.partial, false);
  assert.equal(fake.stripeCustomerExists, false);
  assert.deepEqual(leftovers(), []);
});

test("a customer that is already gone from Stripe counts as deleted", async () => {
  seedAccount();
  fake.stripeCustomerExists = false;
  const result = await erase();
  assert.equal(result.stripeCustomer, "deleted");
  assert.equal(result.partial, false);
});

test("an Apple token that could not be revoked is kept, and a repeat revokes it", async () => {
  seedAccount();
  userRow("APPLE#IDENTITY", { appleRefreshToken: "token" });
  const first = await erase({ appleRevoke: "failed" });
  assert.equal(first.partial, true);
  assert.equal(fake.appleCalls, 0, "the caller already tried in this request");
  assert.deepEqual(leftovers(), [`${keys.bookUserPk(READER)} | APPLE#IDENTITY`]);

  const second = await erase();
  assert.equal(fake.appleCalls, 1);
  assert.equal(second.partial, false);
  assert.deepEqual(leftovers(), []);
});

test("a row written while the erasure runs is removed by the last pass", async () => {
  seedAccount();
  fake.onCognitoDelete = () => {
    userRow("NOTIF#2026-12-01#late", { body: "Your streak is at risk" });
    putScenario(READER, "sub-late", "approved");
  };
  const result = await erase();
  assert.equal(result.partial, false);
  assert.deepEqual(leftovers(), []);
});

test("two erasures at the same time both finish and leave nothing", async () => {
  seedAccount();
  // Real interleaving: every command waits a turn of the event loop.
  fake.table.onCommand = () => new Promise((resolve) => setImmediate(resolve));
  const results = await Promise.all([erase(), erase()]);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(results.map((r) => r.partial), [false, false]);
  const tombstone = fake.table.get(TABLE, keys.bookUserPk(READER), keys.accountStatusSk());
  assert.equal(typeof tombstone?.ttl, "number");
});

test("wherever the function stops, a repeat finds and deletes everything that was left", async () => {
  seedAccount();
  await erase();
  const total = fake.table.commands.length;
  assert.ok(total > 15, `the erasure sends many commands (${total})`);

  for (let cut = 1; cut <= total; cut++) {
    fake.table = new FakeTable();
    fake.stripeCustomerExists = true;
    fake.cognitoUserExists = true;
    seedAccount();
    let sent = 0;
    fake.table.onCommand = () => {
      sent += 1;
      if (sent > cut) fake.stopped = true;
      if (fake.stopped) throw stopped();
    };
    await erase().catch(() => {});

    fake.stopped = false;
    fake.table.onCommand = null;
    const repeat = await erase();
    assert.equal(repeat.partial, false, `stopped after command ${cut}`);
    assert.deepEqual(leftovers(), [], `stopped after command ${cut}`);
    assert.equal(fake.stripeCustomerExists, false, `stopped after command ${cut}`);
    assert.equal(fake.cognitoUserExists, false, `stopped after command ${cut}`);
  }
});

test("a heavy account that does not fit one request is finished by repeats", async (t) => {
  // 60,000 rows and 300 quiz partitions at 20 ms a call is far more than the
  // 30 seconds one request may use. The clock moves only with the calls.
  for (let i = 0; i < 60_000; i++) userRow(`FLOWPOINTS#${String(i).padStart(6, "0")}`);
  for (let i = 1; i <= 300; i++) {
    userRow(keys.quizStateSk("long-book", i));
    put({ PK: keys.quizAttemptPk(READER, "long-book", i), SK: "ATTEMPT#1", userId: READER });
  }
  let clock = 1_800_000_000_000;
  t.mock.method(Date, "now", () => clock);
  fake.table.onCommand = () => {
    clock += 20;
  };

  const LIMIT_MS = 30_000;
  const left = [leftovers().length];
  let runs = 0;
  for (;;) {
    runs += 1;
    const startedAt = clock;
    const result = await erase({ deadlineAtMs: startedAt + LIMIT_MS });
    const spent = clock - startedAt;
    assert.ok(spent < 40_000, `run ${runs} used ${spent} ms`);
    left.push(leftovers().length);
    if (!result.partial) break;
    assert.ok(left.at(-1)! < left.at(-2)!, `run ${runs} made progress`);
    assert.ok(result.residualWarnings.some((w) => /time limit/.test(w)));
    assert.ok(runs < 10, "the erasure finishes");
  }
  assert.ok(runs > 1, "one request was not enough");
  assert.deepEqual(leftovers(), []);
});
