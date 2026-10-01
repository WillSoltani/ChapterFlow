import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appleNotificationStorageLane,
  appleNotificationStorageLaneFor,
} from "./apple-notification-storage-core";
import { buildAppleTransactionClaimRead } from "./apple-transaction-claim-core";
import { buildAppleEntitlementTransactWrite } from "./apple-entitlement-write-core";

test("staging Sandbox notifications resolve and mutate Primary rows", () => {
  const storageLane = appleNotificationStorageLane("Sandbox");
  const originalTransactionId = "1000000987654321";
  const claim = buildAppleTransactionClaimRead({
    tableName: "ChapterFlow-staging",
    originalTransactionId,
    storageLane,
  });
  const entitlement = buildAppleEntitlementTransactWrite({
    tableName: "ChapterFlow-staging",
    userId: "8f14e45f-ea4f-4a1b-8c32-07bbf1cdb22f",
    storageLane,
    updatedAtIso: "2027-01-01T00:00:00.000Z",
    params: {
      plan: "PRO",
      proStatus: "active",
      originalTransactionId,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      appleSignedDateMs: 1_800_000_000_000,
      guard: "activate",
    },
  });

  assert.equal(storageLane, "Primary");
  assert.equal(claim.Key.PK, `BOOKBILLING#APPLETXN#${originalTransactionId}`);
  assert.equal(entitlement.TransactItems[0].Update.Key.SK, "ENTITLEMENT");
});

test("Production notifications cannot enter the TestFlight storage lane", () => {
  assert.equal(appleNotificationStorageLane("Production"), "Primary");
});

// CL-119 (W1-BE-INFRA-IAP invariants 24-26): the opt-in Production TestFlight
// notification lane. A Sandbox-signed notification on a Production deployment
// with APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED on resolves to TestFlightSandbox
// and every key it reads or writes is a TestFlightSandbox key.
test("a Sandbox-signed notification on a Production deployment with the flag on reads and writes only TestFlightSandbox keys", () => {
  const originalTransactionId = "1000000987654321";
  const userId = "8f14e45f-ea4f-4a1b-8c32-07bbf1cdb22f";
  const storageLane = appleNotificationStorageLaneFor({
    deploymentEnvironment: "Production",
    notificationEnvironment: "Sandbox",
  });
  assert.equal(storageLane, "TestFlightSandbox");
  if (storageLane === null) return;

  const claim = buildAppleTransactionClaimRead({
    tableName: "ChapterFlow-prod",
    originalTransactionId,
    storageLane,
  });
  const entitlement = buildAppleEntitlementTransactWrite({
    tableName: "ChapterFlow-prod",
    userId,
    storageLane,
    updatedAtIso: "2027-01-01T00:00:00.000Z",
    params: {
      plan: "PRO",
      proStatus: "active",
      originalTransactionId,
      currentPeriodEnd: "2027-02-01T00:00:00.000Z",
      appleSignedDateMs: 1_800_000_000_000,
      guard: "activate",
    },
  });
  const primaryClaim = buildAppleTransactionClaimRead({
    tableName: "ChapterFlow-prod",
    originalTransactionId,
    storageLane: "Primary",
  });

  assert.equal(claim.Key.PK, `BOOKBILLING#APPLETXN#SANDBOX#${originalTransactionId}`);
  assert.notEqual(claim.Key.PK, primaryClaim.Key.PK, "never the Primary reverse map");
  const update = entitlement.TransactItems[0].Update;
  assert.equal(update.Key.SK, "ENTITLEMENT#APPLE_SANDBOX");
  assert.notEqual(update.Key.SK, "ENTITLEMENT", "never the Primary entitlement row");
  assert.equal(
    update.ExpressionAttributeValues[":entity"],
    "BOOK_USER_ENTITLEMENT_APPLE_SANDBOX",
  );
});

test("Production-on-Production and Sandbox-on-Sandbox notifications stay on Primary; Production on a Sandbox deployment has no lane", () => {
  assert.equal(
    appleNotificationStorageLaneFor({
      deploymentEnvironment: "Production",
      notificationEnvironment: "Production",
    }),
    "Primary",
  );
  assert.equal(
    appleNotificationStorageLaneFor({
      deploymentEnvironment: "Sandbox",
      notificationEnvironment: "Sandbox",
    }),
    "Primary",
  );
  assert.equal(
    appleNotificationStorageLaneFor({
      deploymentEnvironment: "Sandbox",
      notificationEnvironment: "Production",
    }),
    null,
  );
  // The deployment-only mapping is unchanged (the existing tests above).
  assert.equal(appleNotificationStorageLane("Production"), "Primary");
  assert.equal(appleNotificationStorageLane("Sandbox"), "Primary");
});
