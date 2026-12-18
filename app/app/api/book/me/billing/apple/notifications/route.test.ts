// Route seam test for POST /book/me/billing/apple/notifications (CL-119,
// W1-BE-INFRA-IAP invariants 24-26). The verifier is faked with the exact
// rule order of Apple's official library (jws_verification.js
// verifyNotification: app identity first — appAppleId is required only in
// Production and absent from Sandbox payloads — then environment); the lane
// decisions themselves are pinned in the *-core tests. Seams asserted: which
// lane reaches getAppleTransactionClaim and updateUserEntitlementFromApple,
// and the error envelope when the lane is closed.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import * as realJws from "@/app/app/api/book/_lib/apple-jws-verify-core";
import type { AppleSignedDataPolicy } from "@/app/app/api/book/_lib/apple-jws-verify-core";
import type { ApplePurchasePolicy } from "@/app/app/api/book/_lib/apple-purchase-policy-core";
import type { AppleStorageLane } from "@/app/app/api/book/_lib/keys";
import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "8f14e45f-ea4f-4a1b-8c32-07bbf1cdb22f";
const ORIGINAL_TXN = "2000000123456789";
const BUNDLE = "com.chapterflow.ios";
const APP_APPLE_ID = 6787864558;

let testFlightEnabled = true;
function currentPolicy(): ApplePurchasePolicy {
  return {
    bundleId: BUNDLE,
    appAppleId: APP_APPLE_ID,
    productIds: new Set(["com.chapterflow.pro.monthly"]),
    subscriptionGroupIdentifier: "22211821",
    environment: "Production",
    testFlightSandbox: { enabled: testFlightEnabled, qaUserHashes: new Set() },
  };
}

function transaction(environment: "Production" | "Sandbox") {
  const now = Date.now();
  return {
    bundleId: BUNDLE,
    productId: "com.chapterflow.pro.monthly",
    transactionId: `${environment}-renewal-1`,
    originalTransactionId: ORIGINAL_TXN,
    environment,
    subscriptionGroupIdentifier: "22211821",
    appAccountToken: USER,
    inAppOwnershipType: "PURCHASED",
    expiresDate: now + 30 * 24 * 3600 * 1000,
    signedDate: now - 1000,
    type: "Auto-Renewable Subscription",
  };
}

function notification(
  environment: "Production" | "Sandbox",
  appAppleId: number | undefined,
) {
  return {
    notificationType: "DID_RENEW",
    notificationUUID: "0b1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5",
    version: "2.0",
    signedDate: Date.now() - 500,
    data: {
      bundleId: BUNDLE,
      ...(appAppleId === undefined ? {} : { appAppleId }),
      environment,
      signedTransactionInfo: `${environment}-tx`,
    },
  };
}

const SIGNED: Record<string, () => Record<string, unknown>> = {
  // What Apple sends in Sandbox: no appAppleId.
  "sandbox-notification": () => notification("Sandbox", undefined),
  // A Sandbox payload that does carry the app id (the environment check decides).
  "sandbox-notification-with-app-id": () => notification("Sandbox", APP_APPLE_ID),
  "production-notification": () => notification("Production", APP_APPLE_ID),
  "Sandbox-tx": () => transaction("Sandbox"),
  "Production-tx": () => transaction("Production"),
};

const verifiersCreated: string[] = [];
function fakeCreateVerifier(selected: AppleSignedDataPolicy) {
  verifiersCreated.push(selected.environment);
  const lookup = (jws: string) => {
    const make = SIGNED[jws];
    if (!make) throw new realJws.AppleJwsVerificationError("bad_signature", "unknown fixture");
    return make();
  };
  return {
    async notification(jws: string) {
      const payload = lookup(jws) as ReturnType<typeof notification>;
      const data = payload.data as { bundleId?: string; appAppleId?: number; environment?: string };
      if (
        data.bundleId !== selected.bundleId ||
        (selected.environment === "Production" && data.appAppleId !== selected.appAppleId)
      ) {
        throw new realJws.AppleJwsVerificationError("invalid_app_identifier", "fixture");
      }
      if (data.environment !== selected.environment) {
        throw new realJws.AppleJwsVerificationError("invalid_environment", "fixture");
      }
      return payload as unknown as Record<string, unknown>;
    },
    async transaction(jws: string) {
      const payload = lookup(jws);
      if (payload.bundleId !== selected.bundleId) {
        throw new realJws.AppleJwsVerificationError("invalid_app_identifier", "fixture");
      }
      if (payload.environment !== selected.environment) {
        throw new realJws.AppleJwsVerificationError("invalid_environment", "fixture");
      }
      return payload;
    },
    async renewal(jws: string) {
      return lookup(jws);
    },
  };
}

// Claims that exist, per lane (the reverse map row the verify route writes).
let claims: Partial<Record<AppleStorageLane, { userId: string; accountBindingVersion: string }>> = {};
const getAppleTransactionClaim = makeSpy(
  async (_table: string, _originalTransactionId: string, lane: AppleStorageLane) =>
    claims[lane] ?? null,
);
const updateUserEntitlementFromApple = makeSpy(
  async (_table: string, _params: { userId: string }, _lane: AppleStorageLane) => true,
);

class StubAuthError extends Error {}
const envStub = {
  getBookTableName: async () => "book-table-test",
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/apple-env": {
    getAppleIapConfig: async () => currentPolicy(),
  },
  "@/app/app/api/book/_lib/apple-jws-verify-core": {
    ...realJws,
    createAppleSignedDataVerifier: fakeCreateVerifier,
  },
  "@/app/app/api/book/_lib/repo": {
    getAppleTransactionClaim,
    updateUserEntitlementFromApple,
  },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

beforeEach(() => {
  testFlightEnabled = true;
  claims = {
    Primary: { userId: USER, accountBindingVersion: "cognito_sub_v1" },
    TestFlightSandbox: { userId: USER, accountBindingVersion: "cognito_sub_v1" },
  };
  verifiersCreated.length = 0;
  getAppleTransactionClaim.calls.length = 0;
  updateUserEntitlementFromApple.calls.length = 0;
});

after(() => {
  harness.restore();
});

function deliver(signedPayload: string): Request {
  return new Request(
    "https://app.chapterflow.ca/app/api/book/me/billing/apple/notifications",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedPayload }),
    },
  );
}

async function body(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

test("a Sandbox-signed notification on a Production deployment with the flag on reaches getAppleTransactionClaim and updateUserEntitlementFromApple on the TestFlightSandbox lane only", async () => {
  for (const signedPayload of ["sandbox-notification", "sandbox-notification-with-app-id"]) {
    getAppleTransactionClaim.calls.length = 0;
    updateUserEntitlementFromApple.calls.length = 0;
    const res = await POST(deliver(signedPayload));
    assert.equal(res.status, 200, signedPayload);
    assert.deepEqual(await body(res), { applied: true, reason: "DID_RENEW" });
    assert.deepEqual(
      getAppleTransactionClaim.calls.map((call) => call[2]),
      ["TestFlightSandbox"],
      "the claim is read on the TestFlightSandbox lane and nowhere else",
    );
    assert.equal(getAppleTransactionClaim.calls[0]![1], ORIGINAL_TXN);
    assert.deepEqual(
      updateUserEntitlementFromApple.calls.map((call) => call[2]),
      ["TestFlightSandbox"],
      "the entitlement is written on the TestFlightSandbox lane and nowhere else",
    );
    assert.equal(updateUserEntitlementFromApple.calls[0]![1].userId, USER);
  }
});

test("with the flag off it is rejected with transaction_environment_mismatch", async () => {
  testFlightEnabled = false;
  const res = await POST(deliver("sandbox-notification-with-app-id"));
  assert.equal(res.status, 400);
  assert.equal(
    ((await body(res)).error as { code?: string }).code,
    "transaction_environment_mismatch",
  );
  // Apple's real Sandbox shape (no appAppleId) keeps its base answer too.
  const withoutAppId = await POST(deliver("sandbox-notification"));
  assert.equal(withoutAppId.status, 400);
  assert.equal(
    ((await body(withoutAppId)).error as { code?: string }).code,
    "app_apple_id_mismatch",
  );
  assert.deepEqual(verifiersCreated, ["Production", "Production"], "no Sandbox verifier with the flag off");
  assert.equal(getAppleTransactionClaim.calls.length, 0);
  assert.equal(updateUserEntitlementFromApple.calls.length, 0);
});

test("a Sandbox notification with no TestFlightSandbox claim writes nothing", async () => {
  // Only a Primary claim exists for this originalTransactionId: the lane must
  // not fall through to it.
  claims = { Primary: { userId: USER, accountBindingVersion: "cognito_sub_v1" } };
  const res = await POST(deliver("sandbox-notification"));
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { applied: false, reason: "unmapped_transaction" });
  assert.deepEqual(getAppleTransactionClaim.calls.map((call) => call[2]), ["TestFlightSandbox"]);
  assert.equal(updateUserEntitlementFromApple.calls.length, 0);
});

test("a Production notification on the Production deployment stays on Primary with the flag on or off", async () => {
  for (const flag of [true, false]) {
    testFlightEnabled = flag;
    getAppleTransactionClaim.calls.length = 0;
    updateUserEntitlementFromApple.calls.length = 0;
    const res = await POST(deliver("production-notification"));
    assert.equal(res.status, 200);
    assert.deepEqual(getAppleTransactionClaim.calls.map((call) => call[2]), ["Primary"]);
    assert.deepEqual(updateUserEntitlementFromApple.calls.map((call) => call[2]), ["Primary"]);
  }
});
