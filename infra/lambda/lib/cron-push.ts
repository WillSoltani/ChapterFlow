/**
 * Cron push — the hourly cron's push channel (W1-BE-INFRA-IAP Stage 3,
 * CR1-backend-deployability-03; invariants 3-6 and 12).
 *
 * Every cron nudge that writes an in-app row (reading reminder, streak at risk,
 * weekly digest, welcome back, commitment follow-up) calls `push()` right after
 * that write. This module adds no gate and no payload of its own:
 *
 *  - the decision (push channel on, in-app row written this pass, quiet hours,
 *    per-platform local-type exclusion), the per-device settle bound and the
 *    "which answers prune" rule are push-fanout-core's `fanOutPush`, the SAME
 *    core `createNotification` uses on the app path;
 *  - APNs goes through apns-transport's bounded `sendApns`, which builds the body
 *    with push-payload-core's `buildApnsPayload`;
 *  - web-push bodies are push-payload-core's `buildWebPushPayload`, sent through
 *    the `web-push` package with the same SSRF allowlist and `Topic` as
 *    push-service.ts.
 *
 * All app cores are imported by RELATIVE path: the cron is bundled by esbuild
 * with only `infra/` dependencies installed, so nothing here may pull
 * `server-only`, `@/` aliases or push-service.ts.
 *
 * Config (invariant 12): the APNS_* and VAPID_* names push-service.ts reads, from
 * SSM under the cron's own SSM_PARAMETER_PREFIX (the grant that already serves
 * the EMAIL_* config: `ssm:GetParameter(s)` on `parameter<prefix>/*`, KMS decrypt
 * via SSM only). Read ONCE per run. A channel whose config is missing is skipped
 * and counted (`apns_not_configured` / `web_push_not_configured`); a failed read
 * is "unavailable", never mistaken for "not configured", and is not retried.
 * Neither ever prunes. In-app rows and email are untouched either way.
 *
 * Cron notifications are self-notifications: the user's own activity, no actor.
 */

import { DeleteCommand, QueryCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import webpush from "web-push";

import { sendApns as sendApnsTransport, APNS_DEFAULT_HOST, type ApnsConfig } from "../../../app/app/api/book/_lib/apns-transport";
import { MAX_PUSH_FANOUT } from "../../../app/app/api/book/_lib/device-cap-core";
import { isAllowedPushEndpoint } from "../../../app/app/api/book/_lib/push-endpoint-allowlist";
import {
  fanOutPush,
  type LocalTypeExclusions,
  type PushFanOutSummary,
  type PushTransportResult,
  type WebPushSubscription,
} from "../../../app/app/api/book/_lib/push-fanout-core";
import { buildWebPushPayload, routeSpecFor, type PushMessage } from "../../../app/app/api/book/_lib/push-payload-core";

// ── The iOS local-type exclusion (invariant 6) ──────────────────────────────

/**
 * Notification types the iOS app schedules itself as LOCAL notifications, so the
 * cron must never also send them over APNs (the user would get each one twice).
 * Source: Chapterflow-IOS
 * Packages/NotificationsFeature/Sources/NotificationsFeature/LocalNotificationScheduler.swift
 * :252 (reading reminder), :299 (streak at risk), :353 (review due),
 * :402 (commitment follow-up), at integration ea093c9 (OD-14).
 *
 * `review_due` is local-only on iOS (PushNotificationType.swift: "not sent by the
 * server"); no cron or server path emits it, so it is not listed here.
 *
 * APNs only: web rows still receive these pushes. W5-NOTIFY-PUSH owns the iOS
 * side: a type added to the local scheduler must be added here too, and vice versa.
 */
export const IOS_LOCALLY_SCHEDULED_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  "reading_reminder",
  "streak_at_risk",
  "commitment_followup",
]);

/** What the cron hands the shared gate: the iOS set, for iOS rows only. */
export const CRON_PUSH_LOCAL_TYPE_EXCLUSIONS: LocalTypeExclusions = {
  ios: IOS_LOCALLY_SCHEDULED_NOTIFICATION_TYPES,
};

// ── Config (invariant 12) ───────────────────────────────────────────────────

/** The names push-service.ts reads (APNS_* in loadApnsConfig, VAPID_* in ensureConfigured). */
export const CRON_PUSH_SSM_PARAMETER_NAMES = [
  "APNS_KEY_ID",
  "APNS_TEAM_ID",
  "APNS_AUTH_KEY",
  "APNS_BUNDLE_ID",
  "APNS_HOST",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
] as const;

/** Same VAPID subject push-service.ts sets (`webpush.setVapidDetails`). */
export const CRON_VAPID_SUBJECT = "mailto:info@chapterflow.ca";

/**
 * Socket timeout handed to web-push (it destroys the request on expiry). Under
 * push-fanout-core's PUSH_DEVICE_SETTLE_BOUND_MS, which remains the backstop.
 */
export const CRON_WEB_PUSH_TIMEOUT_MS = 8_000;

export type VapidConfig = { publicKey: string; privateKey: string };

export type ChannelState = "configured" | "not_configured" | "unavailable";

export type ChannelConfig<T> =
  | { state: "configured"; value: T }
  | { state: "not_configured" }
  | { state: "unavailable" };

export type CronPushConfig = { apns: ChannelConfig<ApnsConfig>; vapid: ChannelConfig<VapidConfig> };

type Log = (event: string, fields: Record<string, unknown>) => void;

const defaultLog: Log = (event, fields) => console.warn(`[cron-push] ${event}`, fields);

/**
 * Read the push config once, from SSM under `prefix` (default: the cron's
 * SSM_PARAMETER_PREFIX). Values are never logged.
 */
export async function resolveCronPushConfig(
  options: { ssm?: SSMClient; prefix?: string; log?: Log } = {},
): Promise<CronPushConfig> {
  const log = options.log ?? defaultLog;
  const prefix = (options.prefix ?? process.env.SSM_PARAMETER_PREFIX ?? "").trim();
  if (!prefix) {
    log("cron_push_config_no_prefix", {});
    return { apns: { state: "not_configured" }, vapid: { state: "not_configured" } };
  }
  const values: Record<string, string> = {};
  try {
    const ssm = options.ssm ?? new SSMClient({});
    const res = await ssm.send(
      new GetParametersCommand({
        Names: CRON_PUSH_SSM_PARAMETER_NAMES.map((name) => `${prefix}/${name}`),
        WithDecryption: true,
      }),
    );
    for (const p of res.Parameters ?? []) {
      const name = p.Name?.startsWith(`${prefix}/`) ? p.Name.slice(prefix.length + 1) : undefined;
      const value = p.Value?.trim();
      if (name && value) values[name] = value;
    }
  } catch (err) {
    log("cron_push_config_read_failed", { error: (err as { name?: string } | null)?.name ?? "error" });
    return { apns: { state: "unavailable" }, vapid: { state: "unavailable" } };
  }

  const keyId = values.APNS_KEY_ID;
  const teamId = values.APNS_TEAM_ID;
  const authKey = values.APNS_AUTH_KEY;
  const bundleId = values.APNS_BUNDLE_ID;
  const apns: ChannelConfig<ApnsConfig> =
    keyId && teamId && authKey && bundleId
      ? { state: "configured", value: { keyId, teamId, authKey, bundleId, host: values.APNS_HOST || APNS_DEFAULT_HOST } }
      : { state: "not_configured" };

  const publicKey = values.VAPID_PUBLIC_KEY;
  const privateKey = values.VAPID_PRIVATE_KEY;
  const vapid: ChannelConfig<VapidConfig> =
    publicKey && privateKey ? { state: "configured", value: { publicKey, privateKey } } : { state: "not_configured" };

  return { apns, vapid };
}

// ── Transports ──────────────────────────────────────────────────────────────

/** `webpush.sendNotification`'s shape (injectable for tests). */
export type WebPushSendFn = (
  subscription: webpush.PushSubscription,
  payload: string,
  options?: webpush.RequestOptions,
) => Promise<unknown>;

export type CronPushTransports = {
  /** Replace the APNs transport entirely (tests). Default: apns-transport `sendApns`. */
  sendApns?: (config: ApnsConfig, apnsToken: string, message: PushMessage) => Promise<PushTransportResult>;
  /** Point the real APNs transport at another authority (tests: a local HTTP/2 server). */
  apnsAuthority?: string;
  /** Replace `webpush.sendNotification` (tests). */
  webPushSend?: WebPushSendFn;
};

/**
 * One web-push send: the documented payload, the collapse `Topic`, the SSRF
 * allowlist and the gone/other classification exactly as push-service.ts's
 * `sendPushNotification`. Never throws.
 */
export async function sendCronWebPush(
  vapid: VapidConfig,
  subscription: WebPushSubscription,
  message: PushMessage,
  send: WebPushSendFn = webpush.sendNotification,
): Promise<PushTransportResult> {
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    return { sent: false, error: "endpoint_not_allowed" };
  }
  const topic = routeSpecFor(message.type, message.metadata).collapseId;
  try {
    await send(
      { endpoint: subscription.endpoint, keys: subscription.keys },
      JSON.stringify(buildWebPushPayload(message)),
      {
        vapidDetails: { subject: CRON_VAPID_SUBJECT, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
        timeout: CRON_WEB_PUSH_TIMEOUT_MS,
        ...(topic ? { topic } : {}),
      },
    );
    return { sent: true };
  } catch (err) {
    const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
    const status = typeof statusCode === "number" ? statusCode : undefined;
    if (status === 404 || status === 410) return { sent: false, status, error: "web_push_gone" };
    return { sent: false, status, error: status !== undefined ? `web_push_status_${status}` : "web_push_error" };
  }
}

// ── The pusher ──────────────────────────────────────────────────────────────

export type CronPushNotification = {
  type: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown> | undefined;
};

export type CronPushRequest = {
  /** The user's partition key (`BOOKUSER#<id>`). */
  pk: string;
  /** The stored `settings` attribute exactly as the cron's Scan projects it. */
  settings: unknown;
  notification: CronPushNotification;
  /** True only when THIS pass's in-app write for this notification succeeded. */
  inAppRowWritten: boolean;
};

export type CronPushTotals = {
  config: { apns: ChannelState; webPush: ChannelState };
  /** push() calls. */
  requests: number;
  /** Requests skipped before any device read because neither channel is configured. */
  channelsUnconfigured: number;
  /** User-level gate skips, by reason (push_channel_off, quiet_hours, ...). */
  userSkips: Record<string, number>;
  /** Device-level skips, by reason (local_type_excluded, missing_device_address). */
  deviceSkips: Record<string, number>;
  attempted: number;
  sent: number;
  /** Failed sends that were not "gone", by reason (incl. *_not_configured). */
  failed: Record<string, number>;
  pruned: number;
  pruneFailed: number;
  /** push() calls that failed outright (e.g. the device read threw). */
  errors: number;
};

/** The one method a nudge sub-handler needs. */
export type CronPushSink = {
  /** Never throws. Resolves null when nothing was attempted for a config/IO reason. */
  push(request: CronPushRequest): Promise<PushFanOutSummary | null>;
};

export type CronPusher = CronPushSink & { totals(): CronPushTotals };

function add(into: Record<string, number>, from: Partial<Record<string, number>>): void {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + (v ?? 0);
}

/**
 * Conditional delete of exactly the row that got a definitive "gone" answer,
 * keyed by the SK read and conditioned on the `lastSeenAt` read: the same rule
 * as device-token-repo.ts `pruneDeviceTokenRow` on the app path (a device that
 * re-registered in between rewrote the same SK with a newer lastSeenAt and
 * survives). Resolves false when the row changed.
 */
async function pruneCronDevice(
  ddb: DynamoDBDocumentClient,
  tableName: string,
  pk: string,
  row: Record<string, unknown>,
): Promise<boolean> {
  if (typeof row.SK !== "string" || !row.SK.startsWith("DEVICE#")) return false;
  const condition =
    typeof row.lastSeenAt === "string"
      ? { ConditionExpression: "lastSeenAt = :seen", ExpressionAttributeValues: { ":seen": row.lastSeenAt } }
      : { ConditionExpression: "attribute_exists(SK) AND attribute_not_exists(lastSeenAt)" };
  try {
    await ddb.send(new DeleteCommand({ TableName: tableName, Key: { PK: pk, SK: row.SK }, ...condition }));
    return true;
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

export function createCronPusher(params: {
  ddb: DynamoDBDocumentClient;
  tableName: string;
  config: CronPushConfig;
  transports?: CronPushTransports | undefined;
  log?: Log | undefined;
}): CronPusher {
  const { ddb, tableName, config } = params;
  const transports = params.transports ?? {};
  const log = params.log ?? defaultLog;
  const totals: CronPushTotals = {
    config: { apns: config.apns.state, webPush: config.vapid.state },
    requests: 0,
    channelsUnconfigured: 0,
    userSkips: {},
    deviceSkips: {},
    attempted: 0,
    sent: 0,
    failed: {},
    pruned: 0,
    pruneFailed: 0,
    errors: 0,
  };
  const anyChannel = config.apns.state === "configured" || config.vapid.state === "configured";

  const sendApns = async (apnsToken: string, message: PushMessage): Promise<PushTransportResult> => {
    if (config.apns.state !== "configured") {
      return { sent: false, error: config.apns.state === "unavailable" ? "apns_config_unavailable" : "apns_not_configured" };
    }
    if (transports.sendApns) return transports.sendApns(config.apns.value, apnsToken, message);
    return sendApnsTransport({ config: config.apns.value, apnsToken, message, authority: transports.apnsAuthority });
  };

  const sendWebPush = async (subscription: WebPushSubscription, message: PushMessage): Promise<PushTransportResult> => {
    if (config.vapid.state !== "configured") {
      return {
        sent: false,
        error: config.vapid.state === "unavailable" ? "web_push_config_unavailable" : "web_push_not_configured",
      };
    }
    return sendCronWebPush(config.vapid.value, subscription, message, transports.webPushSend);
  };

  return {
    async push(request) {
      totals.requests += 1;
      if (!anyChannel) {
        // Counted, not retried: the next run reads the config again.
        totals.channelsUnconfigured += 1;
        return null;
      }
      try {
        const summary = await fanOutPush(
          {
            settings: request.settings,
            notification: { type: request.notification.type },
            now: new Date(),
            inAppRowWritten: request.inAppRowWritten,
            localTypeExclusions: CRON_PUSH_LOCAL_TYPE_EXCLUSIONS,
          },
          {
            loadDevices: async () => {
              const res = await ddb.send(
                new QueryCommand({
                  TableName: tableName,
                  KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
                  ExpressionAttributeValues: { ":pk": request.pk, ":prefix": "DEVICE#" },
                  Limit: MAX_PUSH_FANOUT,
                }),
              );
              return res.Items ?? [];
            },
            // No `badge`: the cron does not count the unread inbox, and a badge
            // it has not measured is never sent (the icon badge is left as is).
            buildMessage: async () => ({
              type: request.notification.type,
              title: request.notification.title,
              body: request.notification.body,
              metadata: request.notification.metadata,
            }),
            sendApns,
            sendWebPush,
            pruneDevice: (row) => pruneCronDevice(ddb, tableName, request.pk, row),
            log,
          },
        );
        if (summary.userSkip) totals.userSkips[summary.userSkip] = (totals.userSkips[summary.userSkip] ?? 0) + 1;
        add(totals.deviceSkips, summary.skipped);
        add(totals.failed, summary.failed);
        totals.attempted += summary.attempted;
        totals.sent += summary.sent;
        totals.pruned += summary.pruned;
        totals.pruneFailed += summary.pruneFailed;
        return summary;
      } catch (err) {
        totals.errors += 1;
        log("cron_push_failed", {
          type: request.notification.type,
          error: (err as { name?: string } | null)?.name ?? "error",
        });
        return null;
      }
    },
    totals: () => totals,
  };
}
