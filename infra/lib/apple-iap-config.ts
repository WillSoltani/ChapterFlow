export type AppleIapDeploymentEnv = {
  APPLE_IAP_BUNDLE_ID?: string;
  APPLE_IAP_APP_APPLE_ID?: string;
  APPLE_IAP_SUBSCRIPTION_GROUP_ID?: string;
  IOS_STOREKIT_PRODUCT_IDS?: string;
  IOS_APP_STORE_URL?: string;
  /** Remote switches served by the iOS launch config. All optional. */
  IOS_MIN_SUPPORTED_VERSION?: string;
  IOS_LATEST_VERSION?: string;
  IOS_FEATURE_FLAGS?: string;
  IOS_MAINTENANCE_MODE?: string;
  CHAPTERFLOW_ENV?: string;
  APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED?: string;
  APPLE_IAP_TESTFLIGHT_QA_USER_HASHES?: string;
  /** Opt-in: exact "1" makes missing push config block a prod deploy. */
  APPLE_IAP_ENFORCE_PUSH_CONFIG?: string;
  /** Needed for the AASA file; read directly, it is already in the CDK step env. */
  IOS_APP_TEAM_ID?: string;
  /**
   * Comma-separated APNS_* names the deploy workflow found empty. The CDK
   * process never receives the APNs secrets (runtime-secrets-sync.test.ts pins
   * that), so the workflow's pre-CDK step reports presence by name only. When
   * this is defined (even as ""), it is the source of truth for the APNs set.
   */
  APPLE_PUSH_CONFIG_MISSING?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_AUTH_KEY?: string;
  APNS_BUNDLE_ID?: string;
};

/** The APNs credential names whose presence the push config check reports. */
export const APPLE_PUSH_CONFIG_NAMES = [
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_AUTH_KEY",
  "APNS_BUNDLE_ID",
] as const;

const SUBJECT_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Pure synth-time mirror of the runtime StoreKit identity checks. Infra is a
 * separate package, so it deliberately cannot import application route code.
 * It returns nonsecret issue codes only; callers must never print configured
 * values into deployment logs.
 */
export function validateAppleIapDeploymentConfig(
  env: AppleIapDeploymentEnv,
): string[] {
  const issues: string[] = [];
  const bundleId = env.APPLE_IAP_BUNDLE_ID?.trim() ?? "";
  if (!/^[A-Za-z0-9]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleId)) {
    issues.push("E_APPLE_IAP_BUNDLE_ID_INVALID");
  }

  const appAppleId = env.APPLE_IAP_APP_APPLE_ID?.trim() ?? "";
  if (!/^\d{6,15}$/.test(appAppleId) || !Number.isSafeInteger(Number(appAppleId))) {
    issues.push("E_APPLE_IAP_APP_APPLE_ID_INVALID");
  }

  const subscriptionGroup =
    env.APPLE_IAP_SUBSCRIPTION_GROUP_ID?.trim() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/.test(subscriptionGroup)) {
    issues.push("E_APPLE_IAP_SUBSCRIPTION_GROUP_INVALID");
  }

  const productIds = (env.IOS_STOREKIT_PRODUCT_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (
    productIds.length === 0 ||
    new Set(productIds).size !== productIds.length ||
    productIds.some(
      (value) =>
        !/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)+$/.test(value) ||
        value.toLowerCase().includes("placeholder"),
    )
  ) {
    issues.push("E_IOS_STOREKIT_PRODUCT_IDS_INVALID");
  } else if (
    productIds.some((value) =>
      /(?:^|[._-])annual(?:[._-])upfront$/i.test(value),
    )
  ) {
    issues.push("E_IOS_STOREKIT_ANNUAL_UPFRONT_UNSUPPORTED");
  }

  let appStoreUrlInvalid = false;
  try {
    const appStoreUrl = new URL(env.IOS_APP_STORE_URL ?? "");
    const listingId = appStoreUrl.pathname.match(
      /\/id([1-9][0-9]{5,14})\/?$/,
    )?.[1];
    if (
      appStoreUrl.protocol !== "https:" ||
      appStoreUrl.hostname !== "apps.apple.com" ||
      appStoreUrl.port !== "" ||
      appStoreUrl.username ||
      appStoreUrl.password ||
      appStoreUrl.search ||
      appStoreUrl.hash ||
      !listingId ||
      (/^\d{6,15}$/.test(appAppleId) && listingId !== appAppleId)
    ) {
      appStoreUrlInvalid = true;
    }
  } catch {
    appStoreUrlInvalid = true;
  }
  if (appStoreUrlInvalid) issues.push("E_IOS_APP_STORE_URL_INVALID");

  const testFlightFlag =
    env.APPLE_IAP_TESTFLIGHT_SANDBOX_ENABLED?.trim() ?? "";
  const testFlightAllowlist =
    env.APPLE_IAP_TESTFLIGHT_QA_USER_HASHES?.trim() ?? "";
  if (
    testFlightFlag !== "" &&
    testFlightFlag !== "0" &&
    testFlightFlag !== "1"
  ) {
    issues.push("E_APPLE_IAP_TESTFLIGHT_FLAG_INVALID");
  } else if (testFlightFlag !== "1") {
    if (testFlightAllowlist !== "") {
      issues.push("E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_WITHOUT_ENABLE");
    }
  } else if (env.CHAPTERFLOW_ENV?.trim() !== "prod") {
    issues.push("E_APPLE_IAP_TESTFLIGHT_PROD_ONLY");
  } else {
    const qaUserHashes = testFlightAllowlist
      .split(",")
      .map((value) => value.trim());
    if (
      qaUserHashes.length === 0 ||
      qaUserHashes.some((value) => !SUBJECT_HASH_PATTERN.test(value)) ||
      new Set(qaUserHashes).size !== qaUserHashes.length
    ) {
      issues.push("E_APPLE_IAP_TESTFLIGHT_ALLOWLIST_INVALID");
    }
  }

  return issues;
}

/** One to three numeric parts, the form an App Store version has. */
const APP_VERSION_PATTERN = /^\d{1,6}(?:\.\d{1,6}){0,2}$/;

/** What `/config/ios` serves when IOS_LATEST_VERSION is not set. */
const DEFAULT_LATEST_VERSION = "1.0.0";

/** Compares part by part as numbers; a missing part is zero, as the app reads it. */
function isVersionAbove(version: string, other: string): boolean {
  const left = version.split(".").map(Number);
  const right = other.split(".").map(Number);
  for (let part = 0; part < 3; part += 1) {
    const difference = (left[part] ?? 0) - (right[part] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

function isBooleanFlagObject(raw: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return (
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((value) => typeof value === "boolean")
  );
}

/**
 * Nonsecret issue codes for the iOS remote switches. Every one is optional and
 * a blank value means unset. At runtime a malformed switch is ignored (the app
 * must never fail to launch over one), so a typo would look like a switch that
 * was thrown and did nothing. Refusing it here makes the mistake visible while
 * the previous deployment keeps serving. A minimum above the latest version is
 * refused too: it would block every reader with no update that lets them back
 * in. IOS_MESSAGE_OF_THE_DAY is free text and has no malformed form.
 */
export function validateIosRemoteSwitches(env: AppleIapDeploymentEnv): string[] {
  const issues: string[] = [];
  for (const name of ["IOS_MIN_SUPPORTED_VERSION", "IOS_LATEST_VERSION"] as const) {
    const version = env[name]?.trim() ?? "";
    if (version !== "" && !APP_VERSION_PATTERN.test(version)) {
      issues.push(`E_${name}_INVALID`);
    }
  }
  const minimum = env.IOS_MIN_SUPPORTED_VERSION?.trim() ?? "";
  const latest = env.IOS_LATEST_VERSION?.trim() || DEFAULT_LATEST_VERSION;
  if (minimum !== "" && issues.length === 0 && isVersionAbove(minimum, latest)) {
    issues.push("E_IOS_MIN_SUPPORTED_VERSION_ABOVE_LATEST");
  }
  const flags = env.IOS_FEATURE_FLAGS?.trim() ?? "";
  if (flags !== "" && !isBooleanFlagObject(flags)) {
    issues.push("E_IOS_FEATURE_FLAGS_INVALID");
  }
  const maintenance = env.IOS_MAINTENANCE_MODE?.trim() ?? "";
  if (maintenance !== "" && !/^(?:1|true|yes|on|0|false|no|off)$/i.test(maintenance)) {
    issues.push("E_IOS_MAINTENANCE_MODE_INVALID");
  }
  return issues;
}

/**
 * Nonsecret issue codes for the iOS push configuration: the four APNS_*
 * credentials and the Team ID. Presence only; it never reads a value into a
 * message. The set is reported whether or not it is enforced, so a caller can
 * warn on it. An unrecognised name in the workflow's presence report is
 * reported too, never ignored (unknown is not "present").
 */
export function validateApplePushConfig(env: AppleIapDeploymentEnv): string[] {
  const issues: string[] = [];
  const missing = new Set<string>();
  if (env.APPLE_PUSH_CONFIG_MISSING !== undefined) {
    for (const token of env.APPLE_PUSH_CONFIG_MISSING.split(",")) {
      const name = token.trim();
      if (name === "") continue;
      if ((APPLE_PUSH_CONFIG_NAMES as readonly string[]).includes(name)) {
        missing.add(name);
      } else {
        issues.push("E_APPLE_PUSH_CONFIG_PRESENCE_UNRECOGNISED");
      }
    }
  } else {
    for (const name of APPLE_PUSH_CONFIG_NAMES) {
      if ((env[name]?.trim() ?? "") === "") missing.add(name);
    }
  }
  for (const name of APPLE_PUSH_CONFIG_NAMES) {
    if (missing.has(name)) issues.push(`E_${name}_MISSING`);
  }
  if ((env.IOS_APP_TEAM_ID?.trim() ?? "") === "") {
    issues.push("E_IOS_APP_TEAM_ID_MISSING");
  }
  return issues;
}

/**
 * Fail before CDK creates or updates any resource, in every deployment env.
 *
 * Push config (APNS_* and IOS_APP_TEAM_ID) is prod-blocking only behind the
 * explicit opt-in APPLE_IAP_ENFORCE_PUSH_CONFIG=1, so a prod deploy before the
 * owner has supplied the keys still works. Without the opt-in a prod deploy
 * warns with issue codes only. Dev and staging never block on it.
 */
export function assertAppleIapDeploymentConfig(
  deploymentEnvironment: string,
  env: AppleIapDeploymentEnv,
): void {
  const issues = validateAppleIapDeploymentConfig({
    ...env,
    CHAPTERFLOW_ENV: deploymentEnvironment,
  });
  issues.push(...validateIosRemoteSwitches(env));
  if (deploymentEnvironment === "prod") {
    const flag = env.APPLE_IAP_ENFORCE_PUSH_CONFIG?.trim() ?? "";
    const pushIssues = validateApplePushConfig(env);
    if (flag !== "" && flag !== "0" && flag !== "1") {
      issues.push("E_APPLE_IAP_ENFORCE_PUSH_CONFIG_INVALID");
    } else if (flag === "1") {
      issues.push(...pushIssues);
    } else if (pushIssues.length > 0) {
      console.warn(
        "Apple push configuration is incomplete and is NOT blocking this prod " +
          `deploy (set APPLE_IAP_ENFORCE_PUSH_CONFIG=1 to block): ${pushIssues.join(", ")}.`,
      );
    }
  }
  if (issues.length > 0) {
    throw new Error(
      `Refusing to synth the ${deploymentEnvironment} ChapterFlowFrontend stack — ` +
        `native Apple configuration failed: ${issues.join(", ")}.`,
    );
  }
}

/** Backend-only CDK deploys do not construct or publish the frontend runtime. */
export function shouldAssertAppleIapDeploymentConfig(
  frontendDeploymentFlag: string | undefined,
): boolean {
  return frontendDeploymentFlag === "1";
}
