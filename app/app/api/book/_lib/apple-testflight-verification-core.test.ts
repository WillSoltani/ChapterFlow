import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { SignJWT } from "jose";
import {
  AppleJwsVerificationError,
  createAppleSignedDataVerifier,
  type AppleSignedDataPolicy,
  type AppleSignedDataVerifier,
} from "./apple-jws-verify-core";
import {
  INTERMEDIATE_CERT_PEM,
  LEAF_CERT_PEM,
  LEAF_PRIVATE_KEY_PKCS8_DER_B64,
  ROOT_CERT_PEM,
} from "./apple-jws-test-fixtures";
import {
  verifyAppleNotificationWithTestFlightFallback,
  verifyAppleTransactionWithTestFlightFallback,
} from "./apple-testflight-verification-core";
import type { ApplePurchasePolicy } from "./apple-purchase-policy-core";
import { hashAppleTestFlightSubject } from "./apple-testflight-subject-hash-core";

const QA_USER = "8f14e45f-ea4f-4a1b-8c32-07bbf1cdb22f";
const policy: ApplePurchasePolicy = {
  bundleId: "com.chapterflow.ios",
  appAppleId: 6787864558,
  productIds: new Set(["com.chapterflow.pro.monthly"]),
  subscriptionGroupIdentifier: "22211821",
  environment: "Production",
  testFlightSandbox: {
    enabled: true,
    qaUserHashes: new Set([hashAppleTestFlightSubject(QA_USER)]),
  },
};

test("allowlisted QA account falls back only after authenticated environment mismatch", async () => {
  const environments: string[] = [];
  const payload = await verifyAppleTransactionWithTestFlightFallback({
    jws: "fixture",
    policy,
    authenticatedUserId: QA_USER,
    verify: async (_jws, selectedPolicy) => {
      environments.push(selectedPolicy.environment);
      if (selectedPolicy.environment === "Production") {
        throw new AppleJwsVerificationError(
          "invalid_environment",
          "fixture Sandbox JWS",
        );
      }
      return { environment: "Sandbox" };
    },
  });
  assert.deepEqual(environments, ["Production", "Sandbox"]);
  assert.equal(payload.environment, "Sandbox");
});

for (const error of [
  new AppleJwsVerificationError("bad_signature", "fixture"),
  new AppleJwsVerificationError(
    "verification_unavailable",
    "fixture",
    true,
  ),
]) {
  test(`${error.code} never falls back to Sandbox`, async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        verifyAppleTransactionWithTestFlightFallback({
          jws: "fixture",
          policy,
          authenticatedUserId: QA_USER,
          verify: async () => {
            calls += 1;
            throw error;
          },
        }),
      error,
    );
    assert.equal(calls, 1);
  });
}

test("nonallowlisted and disabled accounts never get Sandbox fallback", async () => {
  for (const candidatePolicy of [
    policy,
    {
      ...policy,
      testFlightSandbox: { enabled: false, qaUserHashes: new Set<string>() },
    },
  ]) {
    let calls = 0;
    await assert.rejects(
      () =>
        verifyAppleTransactionWithTestFlightFallback({
          jws: "fixture",
          policy: candidatePolicy,
          authenticatedUserId:
            candidatePolicy === policy
              ? "2c1743a3-9130-4fbf-b67d-f8e4f069f9f9"
              : QA_USER,
          verify: async () => {
            calls += 1;
            throw new AppleJwsVerificationError(
              "invalid_environment",
              "fixture",
            );
          },
        }),
      AppleJwsVerificationError,
    );
    assert.equal(calls, 1);
  }
});

test("ordinary staging Sandbox verification never enters the prod fallback", async () => {
  const sandboxPolicy: ApplePurchasePolicy = {
    ...policy,
    environment: "Sandbox",
    testFlightSandbox: { enabled: false, qaUserHashes: new Set() },
  };
  let calls = 0;
  const payload = await verifyAppleTransactionWithTestFlightFallback({
    jws: "fixture",
    policy: sandboxPolicy,
    authenticatedUserId: QA_USER,
    verify: async (_jws, selectedPolicy) => {
      calls += 1;
      assert.equal(selectedPolicy.environment, "Sandbox");
      return { environment: "Sandbox" };
    },
  });
  assert.equal(calls, 1);
  assert.equal(payload.environment, "Sandbox");
});

// ─── CL-119: App Store notifications on the TestFlight Sandbox lane ─────────
// Notifications carry no user, so the lane is gated by the deployment flag
// (APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED) instead of the QA allowlist. Only an
// AUTHENTICATED identity/environment rejection from the Production verifier may
// fall back: Apple's library raises INVALID_APP_IDENTIFIER (a Sandbox payload
// has no appAppleId) or INVALID_ENVIRONMENT only after the chain and signature
// verified (@apple/app-store-server-library jws_verification.js
// verifyAndDecodeNotification → verifyNotification). The fallback verifier is
// the same pinned root and bundle id in the Sandbox environment; if it rejects
// too, the ORIGINAL error is rethrown, so every non-lane outcome is unchanged.

type FakeVerifier = AppleSignedDataVerifier & { environment: string };

function fakeVerifierFactory(
  outcome: (environment: string) => Record<string, unknown> | Error,
) {
  const created: string[] = [];
  return {
    created,
    createVerifier(selected: AppleSignedDataPolicy): FakeVerifier {
      created.push(selected.environment);
      const run = async () => {
        const result = outcome(selected.environment);
        if (result instanceof Error) throw result;
        return result;
      };
      return {
        environment: selected.environment,
        notification: run,
        transaction: run,
        renewal: run,
      };
    },
  };
}

const disabledPolicy: ApplePurchasePolicy = {
  ...policy,
  testFlightSandbox: { enabled: false, qaUserHashes: new Set() },
};

for (const code of ["invalid_environment", "invalid_app_identifier"] as const) {
  test(`flag on: an authenticated ${code} from Production falls back to the Sandbox verifier`, async () => {
    const factory = fakeVerifierFactory((environment) =>
      environment === "Production"
        ? new AppleJwsVerificationError(code, "fixture Sandbox notification")
        : { data: { environment: "Sandbox" } },
    );
    const verified = await verifyAppleNotificationWithTestFlightFallback({
      signedPayload: "fixture",
      policy,
      createVerifier: factory.createVerifier,
    });
    assert.deepEqual(factory.created, ["Production", "Sandbox"]);
    assert.equal(verified.environment, "Sandbox");
    assert.equal((verified.verifier as FakeVerifier).environment, "Sandbox");
    assert.deepEqual(verified.payload, { data: { environment: "Sandbox" } });
  });
}

test("flag off: a Sandbox notification on Production is rejected exactly as before, with no Sandbox verifier", async () => {
  for (const code of ["invalid_environment", "invalid_app_identifier"] as const) {
    const original = new AppleJwsVerificationError(code, "fixture");
    const factory = fakeVerifierFactory(() => original);
    await assert.rejects(
      () =>
        verifyAppleNotificationWithTestFlightFallback({
          signedPayload: "fixture",
          policy: disabledPolicy,
          createVerifier: factory.createVerifier,
        }),
      (error: unknown) => error === original,
    );
    assert.deepEqual(factory.created, ["Production"]);
  }
});

test("unauthenticated failures never fall back, and a Sandbox rejection rethrows the original error", async () => {
  for (const code of [
    "bad_signature",
    "invalid_certificate",
    "missing_x5c",
    "malformed_jws",
    "verification_unavailable",
  ] as const) {
    const original = new AppleJwsVerificationError(code, "fixture");
    const factory = fakeVerifierFactory(() => original);
    await assert.rejects(
      () =>
        verifyAppleNotificationWithTestFlightFallback({
          signedPayload: "fixture",
          policy,
          createVerifier: factory.createVerifier,
        }),
      (error: unknown) => error === original,
    );
    assert.deepEqual(factory.created, ["Production"], code);
  }
  // A Production notification for another app: Production says wrong app, the
  // Sandbox verifier says wrong environment → the caller still sees the
  // Production verdict (app_apple_id_mismatch at the route), as at base.
  const original = new AppleJwsVerificationError("invalid_app_identifier", "other app");
  const factory = fakeVerifierFactory((environment) =>
    environment === "Production"
      ? original
      : new AppleJwsVerificationError("invalid_environment", "it is Production"),
  );
  await assert.rejects(
    () =>
      verifyAppleNotificationWithTestFlightFallback({
        signedPayload: "fixture",
        policy,
        createVerifier: factory.createVerifier,
      }),
    (error: unknown) => error === original,
  );
  assert.deepEqual(factory.created, ["Production", "Sandbox"]);
});

test("Production and staging deployments verify their own environment once", async () => {
  for (const candidate of [
    policy,
    { ...policy, environment: "Sandbox" as const },
  ]) {
    const factory = fakeVerifierFactory((environment) => ({ data: { environment } }));
    const verified = await verifyAppleNotificationWithTestFlightFallback({
      signedPayload: "fixture",
      policy: candidate,
      createVerifier: factory.createVerifier,
    });
    assert.deepEqual(factory.created, [candidate.environment]);
    assert.equal(verified.environment, candidate.environment);
  }
});

// Real Apple library, real signatures (test chain, offline checks): a Sandbox
// notification without appAppleId — the shape Apple sends in Sandbox — is
// rejected by the Production verifier as invalid_app_identifier, and the lane
// authenticates it with the Sandbox verifier. A tampered payload never passes.
test("real verifier: a signed Sandbox notification without appAppleId reaches the lane only with the flag on", async () => {
  const bundleId = "com.chapterflow.app";
  const signedPolicy: ApplePurchasePolicy = { ...policy, bundleId };
  const options = {
    trustedRootsDer: [new X509Certificate(ROOT_CERT_PEM).raw],
    enableOnlineChecks: false,
  };
  const x5c = [LEAF_CERT_PEM, INTERMEDIATE_CERT_PEM, ROOT_CERT_PEM].map((pem) =>
    pem
      .replace(/-----BEGIN CERTIFICATE-----/g, "")
      .replace(/-----END CERTIFICATE-----/g, "")
      .replace(/\s+/g, ""),
  );
  const signedPayload = await new SignJWT({
    notificationType: "DID_RENEW",
    notificationUUID: "0b1d2e3f-4a5b-4c6d-8e7f-8091a2b3c4d5",
    version: "2.0",
    signedDate: new Date("2027-01-01T00:00:00Z").getTime(),
    data: { bundleId, environment: "Sandbox" },
  })
    .setProtectedHeader({ alg: "ES256", x5c })
    .sign(
      createPrivateKey({
        key: Buffer.from(LEAF_PRIVATE_KEY_PKCS8_DER_B64, "base64"),
        format: "der",
        type: "pkcs8",
      }),
    );
  const createVerifier = (selected: AppleSignedDataPolicy) =>
    createAppleSignedDataVerifier(selected, options);

  await assert.rejects(
    () => createVerifier(signedPolicy).notification(signedPayload),
    (error: unknown) =>
      error instanceof AppleJwsVerificationError &&
      error.code === "invalid_app_identifier",
    "Apple's library checks app identity before environment",
  );
  const verified = await verifyAppleNotificationWithTestFlightFallback({
    signedPayload,
    policy: signedPolicy,
    createVerifier,
  });
  assert.equal(verified.environment, "Sandbox");
  assert.equal(
    (verified.payload.data as { environment?: string }).environment,
    "Sandbox",
  );

  await assert.rejects(
    () =>
      verifyAppleNotificationWithTestFlightFallback({
        signedPayload,
        policy: { ...signedPolicy, testFlightSandbox: { enabled: false, qaUserHashes: new Set() } },
        createVerifier,
      }),
    (error: unknown) =>
      error instanceof AppleJwsVerificationError &&
      error.code === "invalid_app_identifier",
  );

  const [header, body, signature] = signedPayload.split(".");
  const tampered = `${header}.${Buffer.from(
    JSON.stringify({ data: { bundleId, environment: "Sandbox" }, signedDate: 1 }),
  ).toString("base64url")}.${signature}`;
  assert.ok(body);
  await assert.rejects(
    () =>
      verifyAppleNotificationWithTestFlightFallback({
        signedPayload: tampered,
        policy: signedPolicy,
        createVerifier,
      }),
    (error: unknown) =>
      error instanceof AppleJwsVerificationError &&
      error.code !== "invalid_app_identifier" &&
      error.code !== "invalid_environment",
  );
});
