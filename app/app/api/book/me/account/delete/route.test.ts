import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";
import { FakeTable, type FakeCommand } from "@/tests/_lib/fake-table";
import * as keys from "@/app/app/api/book/_lib/keys";
import type { AppleRevokeOutcome } from "@/app/app/api/book/_lib/apple-auth-core";

// POST /me/account/delete against real rows: the route, the erasure and the
// follow-up row are the real modules; AWS, Stripe, Apple and the session are
// fakes. The reply must be the same in every case, because the account is closed
// before the clean-up starts.

const TABLE = "test-book-table";
const ANALYTICS = "test-analytics-table";
const READER = "reader-1c9e";
const SUCCESS = { success: true, redirectTo: "/auth/logout" };

const fake = {
  table: new FakeTable(),
  steps: [] as string[],
  metrics: [] as unknown[],
  cognitoUserExists: true,
  stripeFails: false,
  eraseThrows: false,
  apple: { status: "skipped", reason: "no_apple_identity" } as AppleRevokeOutcome,
  recentAuth: true,
};

class AuthError extends Error {}
const recent = () => {
  if (!fake.recentAuth) throw new AuthError("REAUTH_REQUIRED");
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": {
    ddbDoc: { send: (command: FakeCommand) => fake.table.send(command) },
    s3: {
      async send() {
        fake.steps.push("audio");
        return { IsTruncated: false };
      },
    },
  },
  "@/app/app/api/_lib/auth": {
    AuthError,
    requireUser: async () => ({ sub: READER, email: "reader@example.test" }),
    requireRecentAuth: recent,
  },
  "@/app/app/api/_lib/server-env": {
    getServerEnv: async (name: string) => (name === "COGNITO_USER_POOL_ID" ? "test-pool" : null),
  },
  "./env": envStub(),
  "@/app/app/api/book/_lib/env": envStub(),
  "@/app/app/api/book/_lib/repo": repoStub(),
  "./repo": repoStub(),
  "@/app/app/api/book/_lib/cognito-admin": cognitoStub(),
  "./cognito-admin": cognitoStub(),
  "@/app/app/api/book/_lib/apple-auth": appleStub(),
  "./apple-auth": appleStub(),
  "@/app/app/api/book/_lib/stripe-service": stripeStub(),
  "./stripe-service": stripeStub(),
  "./cloudwatch-metrics": { putOpsMetric: async (...args: unknown[]) => fake.metrics.push(args) },
  "@/lib/logging/logger": { logger: { info() {}, warn() {}, error() {} } },
});

function envStub() {
  return {
    getAppBaseUrl: async () => "https://app.chapterflow.ca",
    getBookTableName: async () => TABLE,
    getBookAnalyticsTableName: async () => ANALYTICS,
    getBookContentBucket: async () => "test-content-bucket",
  };
}

function repoStub() {
  return {
    getUserEntitlement: async () =>
      fake.table.get(TABLE, keys.bookUserPk(READER), keys.entitlementSk()) ?? null,
    async setAccountStatus(tableName: string, userId: string, status: string, opts: Record<string, unknown>) {
      if (fake.eraseThrows && opts.statusReason === "hard_erasure_in_progress") {
        throw Object.assign(new Error("down"), { name: "Outage" });
      }
      fake.steps.push(`status:${String(opts.statusReason)}`);
      fake.table.put(tableName, {
        PK: keys.bookUserPk(userId),
        SK: keys.accountStatusSk(),
        status,
        statusReason: opts.statusReason,
      });
    },
  };
}

function cognitoStub() {
  return {
    NO_COGNITO_USER: "NoCognitoUser",
    async revokeUserSessions(_userId: string, onError: (error: unknown) => Promise<void>) {
      fake.steps.push("sessions");
      if (!fake.cognitoUserExists) {
        await onError(Object.assign(new Error("No matching Cognito user"), { name: "NoCognitoUser" }));
      }
    },
    getCognitoClient: () => ({
      async send(command: FakeCommand) {
        if (command.constructor.name === "ListUsersCommand") {
          return { Users: fake.cognitoUserExists ? [{ Username: "reader" }] : [] };
        }
        fake.steps.push("cognito-user");
        fake.cognitoUserExists = false;
        return {};
      },
    }),
  };
}

function appleStub() {
  return {
    async revokeAppleIdentityOnDelete() {
      fake.steps.push("apple");
      return fake.apple;
    },
  };
}

function stripeStub() {
  return {
    getStripeClient: async () => ({
      subscriptions: {
        async retrieve() {
          return { status: "past_due" };
        },
        async cancel() {
          fake.steps.push("stripe-cancel");
        },
      },
      customers: {
        async del() {
          if (fake.stripeFails) throw Object.assign(new Error("down"), { code: "api_error" });
          fake.steps.push("stripe-customer");
        },
      },
    }),
  };
}

let POST: (req: Request) => Promise<Response>;

before(async () => {
  ({ POST } = await import("./route"));
});
after(() => harness.restore());
beforeEach(() => {
  fake.table = new FakeTable();
  fake.steps = [];
  fake.metrics = [];
  fake.cognitoUserExists = true;
  fake.stripeFails = false;
  fake.eraseThrows = false;
  fake.apple = { status: "skipped", reason: "no_apple_identity" };
  fake.recentAuth = true;

  const own = (SK: string, extra: Record<string, unknown> = {}) =>
    fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK, userId: READER, ...extra });
  own(keys.entitlementSk(), { plan: "PRO", stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" });
  own("PROFILE", { displayName: "Ada" });
  own(keys.scenarioSubmissionSk("book", 1, "s1"), { createdAt: "2026-11-01T10:00:00.000Z" });
  fake.table.put(TABLE, {
    PK: keys.approvedScenarioPk("book", 1),
    SK: keys.approvedScenarioSk("2026-11-01T10:00:00.000Z", "s1"),
    userId: READER,
    scenario: "What happened to me",
  });
});

const call = (body: unknown = { confirm: "DELETE" }) =>
  POST(
    new Request("https://app.chapterflow.ca/app/api/book/me/account/delete", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.chapterflow.ca", host: "app.chapterflow.ca" },
      body: JSON.stringify(body),
    }),
  );

const followUps = () =>
  [...fake.table.rows.values()].filter((row) => row.PK === keys.opsFailurePk() && row.kind === "account_erase");
const readerRows = () =>
  fake.table
    .mentioning(READER)
    .filter((row) => row.SK !== keys.accountStatusSk() && row.PK !== keys.opsFailurePk());

test("deleting an account erases its data, after the steps that need the rows", async () => {
  const res = await call();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), SUCCESS);
  assert.deepEqual(readerRows(), []);
  assert.deepEqual(followUps(), [], "nothing is left for an admin");
  const order = fake.steps.filter((step) => step !== "audio");
  assert.deepEqual(order, [
    "status:user_requested",
    "sessions",
    "apple",
    "stripe-cancel",
    "status:hard_erasure_in_progress",
    "stripe-customer",
    "cognito-user",
  ]);
  assert.equal(fake.metrics.length, 0, "no alarm");
});

test("without the confirmation or a recent sign-in nothing happens", async () => {
  const rows = fake.table.rows.size;
  assert.equal((await call({})).status, 400);
  fake.recentAuth = false;
  assert.equal((await call()).status, 401);
  assert.equal(fake.table.rows.size, rows);
  assert.deepEqual(fake.steps, []);
});

test("an incomplete erasure still answers success and leaves one row for an admin", async () => {
  fake.stripeFails = true;
  const res = await call();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), SUCCESS);
  const [row, ...more] = followUps();
  assert.equal(more.length, 0);
  assert.equal(row?.userId, READER, "the admin erase needs the user id");
  assert.match(String(row?.errorMessage), /Stripe customer could not be deleted.*Repeat it with the admin erase\./);
  assert.ok(fake.metrics.length > 0, "the operator is alarmed");
});

test("an erasure that throws still answers success and leaves one row for an admin", async () => {
  fake.eraseThrows = true;
  const res = await call();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), SUCCESS);
  assert.match(String(followUps()[0]?.errorMessage), /The erasure failed \(Outage\)/);
  assert.equal(followUps().length, 1);
});

test("a repeated request succeeds, finishes the work and clears the earlier row", async () => {
  fake.stripeFails = true;
  await call();
  assert.equal(followUps().length, 1);

  fake.stripeFails = false;
  const metrics = fake.metrics.length;
  const res = await call();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), SUCCESS);
  assert.deepEqual(readerRows(), []);
  assert.deepEqual(followUps(), []);
  // The Cognito user went the first time: a missing user is not a failure now.
  assert.equal(fake.metrics.length, metrics);
  assert.equal([...fake.table.rows.values()].filter((r) => r.kind === "cognito_global_signout").length, 0);
});

test("two requests at the same time both succeed and leave nothing", async () => {
  fake.table.onCommand = () => new Promise((resolve) => setImmediate(resolve));
  const replies = await Promise.all([call(), call()]);
  assert.deepEqual(replies.map((r) => r.status), [200, 200]);
  assert.deepEqual(readerRows(), []);
  assert.deepEqual(followUps(), []);
});

test("a failed Apple revoke keeps the token row for the repeat", async () => {
  fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK: "APPLE#IDENTITY", appleRefreshToken: "token" });
  fake.apple = { status: "failed", attempts: 2, error: "http_503" };
  assert.equal((await call()).status, 200);
  assert.ok(fake.table.get(TABLE, keys.bookUserPk(READER), "APPLE#IDENTITY"));
  assert.equal(fake.table.get(TABLE, keys.bookUserPk(READER), "PROFILE"), undefined);
  assert.equal(followUps().length, 1);
});

test("the revoke is tried once, and the erasure goes by its outcome", async () => {
  const token = () => fake.table.get(TABLE, keys.bookUserPk(READER), "APPLE#IDENTITY");
  for (const [outcome, kept] of [
    [{ status: "failed", attempts: 2, error: "http_503" }, true],
    [{ status: "revoked", attempts: 1 }, false],
  ] as [AppleRevokeOutcome, boolean][]) {
    fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK: "APPLE#IDENTITY", appleRefreshToken: "token" });
    fake.apple = outcome;
    fake.steps = [];
    assert.equal((await call()).status, 200);
    assert.equal(fake.steps.filter((step) => step === "apple").length, 1, outcome.status);
    assert.equal(token() !== undefined, kept, outcome.status);
  }
});

test("no delete is sent once the stop time has passed, and a repeat finishes", async (t) => {
  const startedAt = Date.parse("2026-12-01T10:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: startedAt });
  const { SELF_DELETE_STOP_AFTER_MS } = await import("@/app/app/api/book/_lib/self-delete-erasure");
  fake.table.put(TABLE, { PK: keys.bookUserPk(READER), SK: keys.pairActiveSk(), userId: READER, partnerId: "partner" });
  fake.table.put(TABLE, { PK: keys.bookUserPk("partner"), SK: keys.pairActiveSk(), userId: "partner", partnerId: READER });

  // The first delete takes until the stop time.
  let deletes = 0;
  fake.table.onCommand = (command) => {
    if (!/^(BatchWrite|Delete)Command$/.test(command.constructor.name)) return;
    deletes += 1;
    if (deletes === 1) t.mock.timers.setTime(startedAt + SELF_DELETE_STOP_AFTER_MS);
  };
  const res = await call();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), SUCCESS);
  assert.equal(deletes, 1);
  assert.ok(fake.table.get(TABLE, keys.bookUserPk(READER), "PROFILE"), "kept for the repeat");
  assert.match(String(followUps()[0]?.errorMessage), /time limit was reached/);

  fake.table.onCommand = null;
  assert.equal((await call()).status, 200);
  assert.deepEqual(readerRows(), []);
  assert.deepEqual(followUps(), []);
});

test("a call that hangs cannot hold the reply past the function's limit", async () => {
  const { eraseAfterSelfDelete, SELF_DELETE_REPLY_AFTER_MS, SELF_DELETE_STOP_AFTER_MS } = await import(
    "@/app/app/api/book/_lib/self-delete-erasure"
  );
  // 45 seconds is the server function's limit (infra/lib/chapterflow-frontend-stack.ts).
  assert.ok(SELF_DELETE_STOP_AFTER_MS < SELF_DELETE_REPLY_AFTER_MS && SELF_DELETE_REPLY_AFTER_MS < 45_000);
  const startedAtMs = Date.now();
  await eraseAfterSelfDelete({
    tableName: TABLE,
    userId: READER,
    startedAtMs,
    replyAfterMs: 50,
    before: () => new Promise(() => {}),
  });
  assert.ok(Date.now() - startedAtMs < 5_000);
  assert.match(String(followUps()[0]?.errorMessage), /time limit/);
});

test("a function that is cut off leaves the row behind that says so", async () => {
  // Nothing after the first write gets through, the update of the row included.
  let writes = 0;
  fake.table.onCommand = () => {
    writes += 1;
    if (writes > 1) throw Object.assign(new Error("stopped"), { name: "Stopped" });
  };
  await call();
  fake.table.onCommand = null;
  assert.match(String(followUps()[0]?.errorMessage), /started and has not reported back/);
});
