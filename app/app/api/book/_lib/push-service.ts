import "server-only";

import webpush from "web-push";
import { getServerEnv } from "@/app/app/api/_lib/server-env";
import { APNS_DEFAULT_HOST, sendApns, type ApnsConfig } from "@/app/app/api/book/_lib/apns-transport";
import { isAllowedPushEndpoint } from "@/app/app/api/book/_lib/push-endpoint-allowlist";
import type { PushTransportResult } from "@/app/app/api/book/_lib/push-fanout-core";
import {
  buildWebPushPayload,
  routeSpecFor,
  type PushMessage,
} from "@/app/app/api/book/_lib/push-payload-core";
import { logger } from "@/lib/logging/logger";

let configured = false;

async function ensureConfigured() {
  if (configured) return;
  const publicKey = await getServerEnv("VAPID_PUBLIC_KEY");
  const privateKey = await getServerEnv("VAPID_PRIVATE_KEY");
  if (!publicKey || !privateKey) {
    throw new Error("VAPID keys not configured. Set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.");
  }
  webpush.setVapidDetails("mailto:info@chapterflow.ca", publicKey, privateKey);
  configured = true;
}

export type PushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/**
 * Transport result (push-fanout-core `PushTransportResult`): the HTTP status and
 * APNs reason are kept so the shared core can decide, in one place, which
 * answers are a definitive "gone" (prune) and which are only counted.
 */
export type PushResult = PushTransportResult;

/**
 * Send a Web-Push notification to a browser subscription. Serializes the
 * documented web-push payload (`{ title, body, url, type, route }`, see
 * push-payload-core) that `public/sw.js` consumes.
 */
export async function sendPushNotification(
  subscription: PushSubscription,
  message: PushMessage,
): Promise<PushResult> {
  // SSRF guard: web-push POSTs to this endpoint server-side, and it originates
  // from client-supplied device registration. Refuse anything that isn't a known
  // browser push service over HTTPS so a crafted endpoint can't make us hit
  // internal hosts / cloud metadata.
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    logger.warn("push_service_endpoint_not_allowlisted");
    return { sent: false, error: "endpoint_not_allowed" };
  }
  try {
    await ensureConfigured();
    const payload = buildWebPushPayload(message);
    await webpush.sendNotification(
      { endpoint: subscription.endpoint, keys: subscription.keys },
      JSON.stringify(payload),
      // Coalesce supersedable pushes (reminders, streak-at-risk) via the Web-Push
      // `Topic` header — the web equivalent of APNs apns-collapse-id.
      collapseIdFor(message),
    );
    return { sent: true };
  } catch (error: unknown) {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    const status = typeof statusCode === "number" ? statusCode : undefined;
    if (status === 410 || status === 404) {
      // The subscription is gone; push-fanout-core prunes exactly this row.
      return { sent: false, status, error: "web_push_gone" };
    }
    logger.error("push_service_send_failed", { err: error });
    return { sent: false, status, error: String(error) };
  }
}

function collapseIdFor(message: PushMessage): { topic?: string } | undefined {
  const collapseId = routeSpecFor(message.type, message.metadata).collapseId;
  // Web-Push Topic must be a short URL-safe token; our collapse ids already are.
  return collapseId ? { topic: collapseId } : undefined;
}

// ── APNs (iOS) ────────────────────────────────────────────────────────────────
//
// Token-based (`.p8`) auth: a short-lived ES256 provider JWT (iss=team, kid=key
// id) is sent as `authorization: bearer <jwt>` on an HTTP/2 POST to
// `/3/device/<token>`. Apple rejects tokens older than 1h and rate-limits
// re-issuing them faster than ~20m, so we cache one JWT and refresh at ~50m.
//
// Config (SSM/env — see docs/ENVIRONMENT.md):
//   APNS_KEY_ID   — the .p8 key's Key ID (10 chars)
//   APNS_TEAM_ID  — Apple Developer Team ID (10 chars)
//   APNS_AUTH_KEY — the .p8 private key PEM (PKCS#8). `\n` escapes are allowed.
//   APNS_BUNDLE_ID— the app bundle id → apns-topic
//   APNS_HOST     — optional override; defaults to api.push.apple.com (prod).
//                   Set to api.sandbox.push.apple.com for debug builds.

// The bounded HTTP/2 POST and the ES256 provider token (node:crypto) live in
// apns-transport.ts, which the hourly cron shares; this file only resolves the
// config from SSM/env.

async function loadApnsConfig(): Promise<ApnsConfig | null> {
  const [keyId, teamId, authKey, bundleId, host] = await Promise.all([
    getServerEnv("APNS_KEY_ID"),
    getServerEnv("APNS_TEAM_ID"),
    getServerEnv("APNS_AUTH_KEY"),
    getServerEnv("APNS_BUNDLE_ID"),
    getServerEnv("APNS_HOST"),
  ]);
  if (!keyId || !teamId || !authKey || !bundleId) return null;
  return { keyId, teamId, authKey, bundleId, host: host || APNS_DEFAULT_HOST };
}

/**
 * Send an APNs (iOS) notification for a device token. Emits the documented
 * `aps` + `{ type, route, data }` payload (see docs/ios/PUSH-CONTRACT.md and
 * push-payload-core). Settles within the transport bound as
 * `{ sent:false, error:"apns_timeout" }`, keeps APNs's status and reason for the
 * shared prune decision, and returns `{ sent:false, error:"apns_not_configured" }`
 * (best-effort no-op, never a prune) when the APNS_* env is unset.
 */
export async function sendApnsNotification(
  apnsToken: string,
  message: PushMessage,
): Promise<PushResult> {
  const cfg = await loadApnsConfig();
  if (!cfg) {
    // TODO(B2): APNs credentials not configured in this environment. Registration
    // still works end-to-end; wiring the APNS_* SSM params (docs/ENVIRONMENT.md)
    // switches real delivery on with no code change.
    logger.warn("push_service_apns_not_configured");
    return { sent: false, error: "apns_not_configured" };
  }
  const result = await sendApns({ config: cfg, apnsToken, message });
  if (!result.sent) {
    logger.warn("push_service_apns_send_failed", {
      status: result.status,
      reason: result.reason,
      error: result.error,
    });
  }
  return result;
}

export async function getVapidPublicKey(): Promise<string | undefined> {
  return getServerEnv("VAPID_PUBLIC_KEY");
}
