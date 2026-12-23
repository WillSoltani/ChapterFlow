import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";

// Deleting an account cancels its subscription and deletes the Stripe customer,
// so Stripe sends events for it while the erasure runs and afterwards. They must
// be acknowledged (or Stripe retries for three days and the webhook alarm fires)
// and must never write billing data back into the erased account. Refunds and
// disputes still reach the finance records. An account that keeps its data keeps
// getting its events, also when an admin closed it.

const fake = {
  /** Why the account is closed, or null for an account that is open. */
  closedReason: null as string | null,
  mappedUser: null as string | null,
  customer: "deleted" as "deleted" | "active" | "error",
  writes: [] as string[],
  billingEvents: [] as Record<string, unknown>[],
  completed: 0,
};
const write = (name: string) => async () => {
  fake.writes.push(name);
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/env": {
    getBookTableName: async () => "TestTable",
    getBookAnalyticsTableName: async () => "TestAnalytics",
  },
  "@/app/app/api/book/_lib/stripe-service": {
    getStripeWebhookSecretOrThrow: async () => "whsec_test",
    getStripeClient: async () => ({
      webhooks: { constructEvent: (payload: string) => JSON.parse(payload) },
      paymentIntents: { retrieve: async () => ({}) },
      charges: { retrieve: async () => ({ customer: "cus_1", created: 1_700_000_000 }) },
      customers: {
        async retrieve(id: string) {
          if (fake.customer === "error") throw new Error("Stripe is down");
          return fake.customer === "deleted" ? { id, deleted: true } : { id, email: "reader@example.test" };
        },
      },
    }),
  },
  "@/app/app/api/book/_lib/analytics-repo": { analyticsTrackSubscription: write("analytics") },
  "@/app/app/api/book/_lib/cloudwatch-metrics": { putOpsMetric: write("metric") },
  "@/app/app/api/book/_lib/trial-ending-email": {
    sendTrialEndingEmail: async () => {
      fake.writes.push("trial-email");
      return { sent: true };
    },
  },
  "@/app/app/api/book/_lib/repo": {
    getUserIdByStripeCustomer: async () => fake.mappedUser,
    getAccountStatus: async () =>
      fake.closedReason ? { status: "deleted", statusReason: fake.closedReason } : null,
    claimStripeWebhookEvent: async () => "claimed",
    completeStripeWebhookEvent: async () => {
      fake.completed += 1;
    },
    releaseStripeWebhookClaim: async () => {},
    mapStripeCustomerToUser: write("map"),
    updateUserEntitlementFromStripe: write("entitlement"),
    setEntitlementDisputeMarker: write("dispute-marker"),
    recordBillingEvent: async (_table: string, row: Record<string, unknown>) => {
      fake.billingEvents.push(row);
    },
  },
  "@/lib/logging/logger": { logger: { info() {}, warn() {}, error() {} } },
});

let POST: (req: Request) => Promise<Response>;
before(async () => {
  ({ POST } = await import("./route"));
});
after(() => harness.restore());
beforeEach(() => {
  Object.assign(fake, {
    closedReason: null,
    mappedUser: null,
    customer: "deleted",
    writes: [],
    billingEvents: [],
    completed: 0,
  });
});

const send = (type: string, object: Record<string, unknown>) =>
  POST(
    new Request("https://app.chapterflow.ca/app/api/book/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=test" },
      body: JSON.stringify({ id: `evt_${type}`, type, created: 2_000, data: { object } }),
    }),
  );

const subscription = { id: "sub_1", customer: "cus_1", status: "canceled" };
const ACCOUNT_EVENTS: [string, Record<string, unknown>][] = [
  ["checkout.session.completed", { customer: "cus_1", subscription: "sub_1", metadata: { userId: "reader" } }],
  ["checkout.session.async_payment_succeeded", { customer: "cus_1", metadata: { userId: "reader" } }],
  ["customer.subscription.updated", subscription],
  ["customer.subscription.deleted", subscription],
  ["customer.subscription.trial_will_end", subscription],
  ["invoice.paid", { customer: "cus_1", subscription: "sub_1" }],
  ["invoice.payment_failed", { customer: "cus_1", subscription: "sub_1" }],
  ["customer.deleted", { id: "cus_1" }],
];

for (const [type, object] of ACCOUNT_EVENTS) {
  for (const reason of ["user_requested", "hard_erasure_in_progress", "hard_erasure_completed"]) {
    test(`${type} during the deletion (${reason}) is acknowledged and writes nothing`, async () => {
      fake.closedReason = reason;
      fake.mappedUser = "reader";
      assert.equal((await send(type, object)).status, 200);
      assert.deepEqual(fake.writes, []);
      assert.equal(fake.completed, 1);
    });
  }

  test(`${type} after the deletion is acknowledged and writes nothing`, async () => {
    // The status row and the customer map are gone; only Stripe still knows.
    assert.equal((await send(type, object)).status, 200);
    assert.deepEqual(fake.writes, []);
    assert.equal(fake.completed, 1);
  });
}

test("an event for an unknown customer that still exists keeps being retried", async () => {
  for (const customer of ["active", "error"] as const) {
    fake.customer = customer;
    assert.equal((await send("customer.subscription.deleted", subscription)).status, 500);
  }
  assert.equal(fake.completed, 0);
});

test("an active account is unaffected", async () => {
  fake.mappedUser = "reader";
  fake.customer = "active";
  assert.equal((await send("invoice.paid", { customer: "cus_1", subscription: "sub_1" })).status, 200);
  assert.deepEqual(fake.writes, ["entitlement", "analytics"]);
});

test("a refund and a dispute after the deletion are recorded once and not retried", async () => {
  assert.equal((await send("charge.dispute.created", { id: "dp_1", charge: "ch_1", amount: 500 })).status, 200);
  assert.equal(
    (await send("charge.refunded", { id: "ch_1", customer: "cus_1", amount_refunded: 500, currency: "cad" })).status,
    200,
  );
  assert.deepEqual(fake.billingEvents.map((row) => [row.kind, row.userId]), [
    ["dispute", null],
    ["refund", null],
  ]);
  assert.deepEqual(fake.writes, []);
});

// The admin lifecycle action closes an account and cancels its subscription but
// erases nothing, and the account can be reactivated: it must not come back with
// a plan nobody pays for, or without the mark a chargeback leaves.
for (const reason of ["admin_deleted", "admin_deleted: asked by phone"]) {
  test(`an account closed by an admin (${reason}) still follows its subscription`, async () => {
    fake.closedReason = reason;
    fake.mappedUser = "reader";
    fake.customer = "active";
    assert.equal((await send("customer.subscription.deleted", subscription)).status, 200);
    assert.deepEqual(fake.writes, ["map", "entitlement", "analytics"]);
  });

  test(`an account closed by an admin (${reason}) still gets and loses the dispute mark`, async () => {
    fake.closedReason = reason;
    fake.mappedUser = "reader";
    assert.equal((await send("charge.dispute.created", { id: "dp_1", charge: "ch_1", amount: 500 })).status, 200);
    assert.deepEqual(fake.writes, ["entitlement", "dispute-marker"]);
    assert.equal((await send("charge.dispute.closed", { id: "dp_1", charge: "ch_1", status: "won" })).status, 200);
    assert.deepEqual(fake.writes, ["entitlement", "dispute-marker", "entitlement", "dispute-marker"]);
  });
}

test("an open account whose customer was removed in Stripe loses its plan", async () => {
  // Our customers carry the user id, so the event names the reader by itself.
  const metadata = { userId: "reader" };
  fake.mappedUser = "reader";
  assert.equal((await send("customer.subscription.deleted", { ...subscription, metadata })).status, 200);
  assert.deepEqual(fake.writes, ["map", "entitlement", "analytics"]);
  assert.equal((await send("customer.deleted", { id: "cus_1", metadata })).status, 200);
  assert.deepEqual(fake.writes, ["map", "entitlement", "analytics", "entitlement"]);
});

test("a dispute opened or closed during the deletion does not touch the entitlement", async () => {
  fake.closedReason = "hard_erasure_in_progress";
  fake.mappedUser = "reader";
  assert.equal((await send("charge.dispute.created", { id: "dp_1", charge: "ch_1", amount: 500 })).status, 200);
  assert.equal((await send("charge.dispute.closed", { id: "dp_1", charge: "ch_1", status: "won" })).status, 200);
  assert.equal(fake.billingEvents.length, 1);
  assert.deepEqual(fake.writes, []);
});
