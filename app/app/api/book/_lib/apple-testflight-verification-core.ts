import {
  AppleJwsVerificationError,
  type AppleSignedDataPolicy,
  type AppleSignedDataVerifier,
} from "./apple-jws-verify-core";
import {
  isAppleTestFlightSandboxNotificationLaneEnabled,
  isAppleTestFlightSandboxUserAllowed,
  type ApplePurchasePolicy,
  type AppleStoreEnvironment,
} from "./apple-purchase-policy-core";

/**
 * Authenticate with the deployment's normal verifier first. Only an
 * authenticated INVALID_ENVIRONMENT from Production may fall back to Sandbox,
 * and only for an exact allowlisted Cognito UUID. Signature/profile/OCSP errors
 * never fall back.
 */
export async function verifyAppleTransactionWithTestFlightFallback(input: {
  jws: string;
  policy: ApplePurchasePolicy;
  authenticatedUserId: string;
  verify(
    jws: string,
    policy: AppleSignedDataPolicy,
  ): Promise<Record<string, unknown>>;
}): Promise<Record<string, unknown>> {
  try {
    return await input.verify(input.jws, input.policy);
  } catch (error) {
    if (
      error instanceof AppleJwsVerificationError &&
      error.code === "invalid_environment" &&
      isAppleTestFlightSandboxUserAllowed(
        input.policy,
        input.authenticatedUserId,
      )
    ) {
      return input.verify(input.jws, {
        ...input.policy,
        environment: "Sandbox",
      });
    }
    throw error;
  }
}

/**
 * Codes the official verifier raises only AFTER the JWS chain, signature and
 * (in Production) OCSP checks passed: the payload is authentic but names a
 * different app identity or environment. For a notification, Apple's library
 * checks app identity first, and a Sandbox payload carries no appAppleId, so a
 * genuine Sandbox notification reaches a Production verifier as
 * INVALID_APP_IDENTIFIER, not INVALID_ENVIRONMENT
 * (@apple/app-store-server-library jws_verification.js verifyNotification).
 */
const AUTHENTICATED_NOTIFICATION_IDENTITY_CODES: ReadonlySet<string> = new Set([
  "invalid_environment",
  "invalid_app_identifier",
]);

export type AppleNotificationVerification = {
  payload: Record<string, unknown>;
  /** The verifier that authenticated the payload; nested JWSs must use it. */
  verifier: AppleSignedDataVerifier;
  /** The Apple environment that verifier is bound to. */
  environment: AppleStoreEnvironment;
};

/**
 * CL-119: verify an App Store notification with the deployment's verifier. On
 * a Production deployment with the TestFlight lane enabled
 * (APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED), an authenticated identity/environment
 * rejection may be re-verified with Apple's Sandbox verifier (same pinned
 * root, same bundle id). Notifications carry no user, so the flag gates this
 * instead of the QA allowlist. If the Sandbox verifier rejects too, the
 * ORIGINAL error is rethrown, so every non-lane outcome is exactly what the
 * deployment verifier said. Signature, certificate, OCSP and malformed-JWS
 * errors never fall back.
 */
export async function verifyAppleNotificationWithTestFlightFallback(input: {
  signedPayload: string;
  policy: ApplePurchasePolicy;
  createVerifier(policy: AppleSignedDataPolicy): AppleSignedDataVerifier;
}): Promise<AppleNotificationVerification> {
  const deploymentVerifier = input.createVerifier(input.policy);
  try {
    return {
      payload: await deploymentVerifier.notification(input.signedPayload),
      verifier: deploymentVerifier,
      environment: input.policy.environment,
    };
  } catch (error) {
    if (
      !(error instanceof AppleJwsVerificationError) ||
      !AUTHENTICATED_NOTIFICATION_IDENTITY_CODES.has(error.code) ||
      !isAppleTestFlightSandboxNotificationLaneEnabled(input.policy)
    ) {
      throw error;
    }
    const sandboxVerifier = input.createVerifier({
      ...input.policy,
      environment: "Sandbox",
    });
    let payload: Record<string, unknown>;
    try {
      payload = await sandboxVerifier.notification(input.signedPayload);
    } catch {
      throw error;
    }
    return { payload, verifier: sandboxVerifier, environment: "Sandbox" };
  }
}
