import type { AppleStorageLane } from "./keys";
import type { AppleStoreEnvironment } from "./apple-purchase-policy-core";

/**
 * Notifications signed in the deployment's own environment: Production accepts
 * signed Production notifications; dev/staging accept signed Sandbox
 * notifications. Neither is the opt-in Production TestFlight lane, so both use
 * the byte-compatible Primary storage namespace (see
 * appleNotificationStorageLaneFor for the TestFlight lane).
 */
export function appleNotificationStorageLane(
  deploymentEnvironment: AppleStoreEnvironment,
): AppleStorageLane {
  const lanes: Record<AppleStoreEnvironment, AppleStorageLane> = {
    Production: "Primary",
    Sandbox: "Primary",
  };
  return lanes[deploymentEnvironment];
}

/**
 * CL-119: the storage lane for a notification that has already been verified
 * and resolved (resolveAppleNotificationEnvelope, which alone decides whether
 * the flag-gated TestFlight lane is open). A notification signed in the
 * deployment's own environment keeps the deployment mapping above; a Sandbox
 * notification on a Production deployment belongs to the isolated
 * TestFlightSandbox lane and never touches a Primary key. Any other pairing
 * has no lane.
 */
export function appleNotificationStorageLaneFor(input: {
  deploymentEnvironment: AppleStoreEnvironment;
  notificationEnvironment: AppleStoreEnvironment;
}): AppleStorageLane | null {
  if (input.notificationEnvironment === input.deploymentEnvironment) {
    return appleNotificationStorageLane(input.deploymentEnvironment);
  }
  if (
    input.deploymentEnvironment === "Production" &&
    input.notificationEnvironment === "Sandbox"
  ) {
    return "TestFlightSandbox";
  }
  return null;
}
