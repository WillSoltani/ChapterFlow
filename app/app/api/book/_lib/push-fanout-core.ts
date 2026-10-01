/**
 * Shared push fan-out gate — the ONE place that decides, for a
 * (stored settings, device row, notification, now) tuple, whether a push is
 * sent (W1-BE-INFRA-IAP invariant 3). The app path (`createNotification` in
 * notifications-repo.ts) and the hourly cron's sub-handlers (infra/lambda)
 * both call it; neither keeps a gate of its own.
 *
 * Dependency-free on purpose: it imports only relative, dependency-free cores
 * (no `@/` aliases, no `server-only`, no AWS), because the cron bundles it by
 * relative path with only `infra/` dependencies installed. All I/O — device
 * reads, transports, the device-row prune, logging — is injected.
 *
 * Gates, in order (every one fails closed: unknown is never an opt-in):
 *  1. `settings.notifications.channels.push === true` (invariant 4).
 *  2. The notification's in-app row was written in the same pass (invariant 4).
 *  3. Promotional notifications need `settings.notifications.marketingPush ===
 *     true`; absent or any other value is "not opted in" (invariant 8;
 *     CR2-third-party-extensions-policy-03, App Store Guideline 4.5.4).
 *  4. Quiet hours (invariant 7; server half of CR1-backend-deployability-02):
 *     suppress only when `quietHoursEnabled === true` AND both
 *     `quietHoursStart`/`quietHoursEnd` match HH:MM AND `now`, read in
 *     `reminderTimezone` (UTC when Intl rejects the zone), is inside
 *     [start, end) — wrapping midnight when start > end. An absent flag never
 *     suppresses, even with stored times: the web PATCHes unchosen default
 *     times (useBookPreferences.ts) and renders no quiet-hours control.
 *     Suppression touches the push only; nothing is queued or resent.
 *  5. A per-platform local-type exclusion supplied by the caller (the cron
 *     passes the iOS locally-scheduled set; the app path passes none).
 *
 * Pruning (invariant 10): only a definitive "gone" answer — APNs HTTP 410
 * (`Unregistered`) or web-push 404/410 — prunes, and only the row that got it.
 * `BadDeviceToken`, `DeviceTokenNotForTopic`, timeouts and
 * `apns_not_configured` are logged and counted, never pruned: a wrong
 * APNS_HOST or APNS_BUNDLE_ID must not wipe every iOS registration.
 *
 * Settings keys consumed (stored-data contract pinned by W1-BE-PROFILE-PREFS's
 * `settings.get` fixture): `notifications.channels.push`,
 * `notifications.marketingPush`, `notifications.quietHoursEnabled`,
 * `notifications.quietHoursStart`, `notifications.quietHoursEnd`,
 * `notifications.reminderTimezone`.
 */

import { MAX_PUSH_FANOUT } from "./device-cap-core";
import type { PushMessage } from "./push-payload-core";

// ── Settings (declared locally; parsed defensively) ─────────────────────────

/** `HH:MM`, 00:00–23:59. Stored rows written before validation may not match. */
export const QUIET_HOURS_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export type QuietHoursWindow = {
  /** Minutes after local midnight, inclusive. */
  startMinutes: number;
  /** Minutes after local midnight, exclusive. */
  endMinutes: number;
  /** IANA zone Intl accepted, else "UTC". */
  timeZone: string;
};

/** The narrow view of `settings.notifications` this gate reads. */
export type PushPrefs = {
  pushChannelOn: boolean;
  marketingPushOptIn: boolean;
  /** null ⇔ quiet hours are not in force (flag not `true`, or a time malformed). */
  quietHours: QuietHoursWindow | null;
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function hhmmToMinutes(value: unknown): number | null {
  if (typeof value !== "string" || !QUIET_HOURS_TIME_PATTERN.test(value)) return null;
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
}

/** An IANA zone `Intl.DateTimeFormat` accepts, else "UTC" (the cron's convention). */
export function resolvePushTimeZone(zone: unknown): string {
  if (typeof zone !== "string" || zone.length === 0) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

/**
 * Parse the stored `settings` attribute (the object that holds
 * `notifications`: what `getUserSettingsItem` returns under `.settings`, and
 * what the cron's Scan projects as `settings`). Anything unparseable reads as
 * "no push, no opt-in, no quiet hours".
 */
export function readPushPrefs(storedSettings: unknown): PushPrefs {
  const notifications = asRecord(asRecord(storedSettings)?.notifications);
  const channels = asRecord(notifications?.channels);
  let quietHours: QuietHoursWindow | null = null;
  if (notifications?.quietHoursEnabled === true) {
    const startMinutes = hhmmToMinutes(notifications.quietHoursStart);
    const endMinutes = hhmmToMinutes(notifications.quietHoursEnd);
    if (startMinutes !== null && endMinutes !== null) {
      quietHours = {
        startMinutes,
        endMinutes,
        timeZone: resolvePushTimeZone(notifications.reminderTimezone),
      };
    }
  }
  return {
    pushChannelOn: channels?.push === true,
    marketingPushOptIn: notifications?.marketingPush === true,
    quietHours,
  };
}

function minutesInZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return hour * 60 + minute;
}

/** True when `now`, read in the window's zone, is inside [start, end). */
export function isInQuietHours(window: QuietHoursWindow, now: Date): boolean {
  const { startMinutes: start, endMinutes: end } = window;
  if (start === end) return false; // an empty window suppresses nothing
  const current = minutesInZone(now, window.timeZone);
  return start < end ? current >= start && current < end : current >= start || current < end;
}

// ── The decision ─────────────────────────────────────────────────────────────

export type PushPlatform = "ios" | "web";

/**
 * Per-platform notification types never pushed to that platform (the cron's
 * iOS-local set, invariant 6). The constant itself lives with its caller.
 */
export type LocalTypeExclusions = Partial<Record<PushPlatform, ReadonlySet<string>>>;

export type PushNotificationInput = {
  type: string;
  /** Commercial send (admin segment blast). Needs `marketingPush === true`. */
  promotional?: boolean | undefined;
};

export type PushUserSkipReason =
  | "push_channel_off"
  | "in_app_row_not_written"
  | "promotional_not_opted_in"
  | "quiet_hours";

export type PushDeviceSkipReason = "local_type_excluded" | "missing_device_address";

export type PushSkipReason = PushUserSkipReason | PushDeviceSkipReason;

export type WebPushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };

export type PushSendDecision =
  | { send: true; transport: "apns"; apnsToken: string }
  | { send: true; transport: "web_push"; subscription: WebPushSubscription };

export type PushDecision = PushSendDecision | { send: false; reason: PushSkipReason };

type UserDecisionInput = {
  prefs: PushPrefs;
  notification: PushNotificationInput;
  now: Date;
  inAppRowWritten: boolean;
};

function decideUser(input: UserDecisionInput): PushUserSkipReason | null {
  if (!input.prefs.pushChannelOn) return "push_channel_off";
  if (!input.inAppRowWritten) return "in_app_row_not_written";
  if (input.notification.promotional === true && !input.prefs.marketingPushOptIn) {
    return "promotional_not_opted_in";
  }
  if (input.prefs.quietHours && isInQuietHours(input.prefs.quietHours, input.now)) return "quiet_hours";
  return null;
}

function decideDevice(
  device: unknown,
  notification: PushNotificationInput,
  localTypeExclusions: LocalTypeExclusions | undefined,
): PushSendDecision | { send: false; reason: PushDeviceSkipReason } {
  const row = asRecord(device) ?? {};
  // Same routing as the base loop: `platform === "ios"` → APNs; every other
  // row is a web-push subscription.
  const platform: PushPlatform = row.platform === "ios" ? "ios" : "web";
  if (localTypeExclusions?.[platform]?.has(notification.type)) {
    return { send: false, reason: "local_type_excluded" };
  }
  if (platform === "ios") {
    const apnsToken = row.apnsToken;
    return typeof apnsToken === "string" && apnsToken.length > 0
      ? { send: true, transport: "apns", apnsToken }
      : { send: false, reason: "missing_device_address" };
  }
  const endpoint = row.endpoint;
  const keys = asRecord(row.keys);
  const p256dh = keys?.p256dh;
  const auth = keys?.auth;
  if (
    typeof endpoint === "string" && endpoint.length > 0 &&
    typeof p256dh === "string" && p256dh.length > 0 &&
    typeof auth === "string" && auth.length > 0
  ) {
    return { send: true, transport: "web_push", subscription: { endpoint, keys: { p256dh, auth } } };
  }
  return { send: false, reason: "missing_device_address" };
}

export type PushDecisionInput = {
  /** The stored `settings` attribute (see readPushPrefs). */
  settings: unknown;
  /** One stored DEVICE# row. */
  device: unknown;
  notification: PushNotificationInput;
  now: Date;
  inAppRowWritten: boolean;
  localTypeExclusions?: LocalTypeExclusions | undefined;
};

/** Whether this notification is pushed to this device of this user, now. */
export function decidePush(input: PushDecisionInput): PushDecision {
  const userSkip = decideUser({
    prefs: readPushPrefs(input.settings),
    notification: input.notification,
    now: input.now,
    inAppRowWritten: input.inAppRowWritten,
  });
  if (userSkip) return { send: false, reason: userSkip };
  return decideDevice(input.device, input.notification, input.localTypeExclusions);
}

// ── Transport results and pruning ────────────────────────────────────────────

/** What a transport reports. `status` is the HTTP status when one was received. */
export type PushTransportResult = {
  sent: boolean;
  status?: number | undefined;
  /** APNs JSON `reason` (e.g. "Unregistered", "BadDeviceToken"). */
  reason?: string | undefined;
  error?: string | undefined;
};

export type PushTransport = "apns" | "web_push";

/** Only APNs 410 and web-push 404/410 mean the device is gone for good. */
export function isDefinitivelyGone(transport: PushTransport, result: PushTransportResult): boolean {
  if (result.sent) return false;
  if (transport === "apns") return result.status === 410;
  return result.status === 404 || result.status === 410;
}

function failureKey(result: PushTransportResult): string {
  return result.reason || result.error || (result.status !== undefined ? `status_${result.status}` : "unknown");
}

// ── The fan-out driver ───────────────────────────────────────────────────────

/**
 * Per-device settle bound for the whole send (config load, signing, transport).
 * The APNs transport's own bound (apns-transport.ts, APNS_REQUEST_BOUND_MS) is
 * shorter and normally wins, destroying its session; this backstop guarantees
 * that no sender, of either transport, holds the caller past it.
 */
export const PUSH_DEVICE_SETTLE_BOUND_MS = 10_000;

export type PushFanOutDeps = {
  /** Read the user's DEVICE# rows. Called only when the user-level gates pass. */
  loadDevices(): Promise<unknown[]>;
  /** Build the message (e.g. with the unread badge). Called only when a device will be sent to. */
  buildMessage(): Promise<PushMessage>;
  sendApns(apnsToken: string, message: PushMessage): Promise<PushTransportResult>;
  sendWebPush(subscription: WebPushSubscription, message: PushMessage): Promise<PushTransportResult>;
  /** Delete exactly this device row (conditionally); resolves false when the row changed. */
  pruneDevice(device: UnknownRecord): Promise<boolean>;
  log?(event: string, fields: Record<string, unknown>): void;
  /** Test seam; defaults to PUSH_DEVICE_SETTLE_BOUND_MS. */
  settleBoundMs?: number | undefined;
};

export type PushFanOutInput = {
  settings: unknown;
  notification: PushNotificationInput;
  now: Date;
  inAppRowWritten: boolean;
  localTypeExclusions?: LocalTypeExclusions | undefined;
};

export type PushFanOutSummary = {
  /** Set when a user-level gate stopped the push before any device was read. */
  userSkip?: PushUserSkipReason | undefined;
  attempted: number;
  sent: number;
  /** Device-level skips, by reason. */
  skipped: Partial<Record<PushDeviceSkipReason, number>>;
  /** Failed sends that were not definitive "gone" answers, by APNs reason or error. */
  failed: Record<string, number>;
  pruned: number;
  pruneFailed: number;
};

function bump<K extends string>(counts: Partial<Record<K, number>>, key: K): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

async function settleWithin(
  send: () => Promise<PushTransportResult>,
  boundMs: number,
): Promise<PushTransportResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PushTransportResult>((resolve) => {
    timer = setTimeout(() => resolve({ sent: false, error: "push_send_timeout" }), boundMs);
  });
  const attempt = send().catch((): PushTransportResult => ({ sent: false, error: "push_send_threw" }));
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Decide and send one notification to all of a user's devices, concurrently,
 * each settling within the bound, then prune the rows that answered "gone".
 * Never throws for a per-device failure.
 */
export async function fanOutPush(input: PushFanOutInput, deps: PushFanOutDeps): Promise<PushFanOutSummary> {
  const summary: PushFanOutSummary = { attempted: 0, sent: 0, skipped: {}, failed: {}, pruned: 0, pruneFailed: 0 };
  const userSkip = decideUser({
    prefs: readPushPrefs(input.settings),
    notification: input.notification,
    now: input.now,
    inAppRowWritten: input.inAppRowWritten,
  });
  if (userSkip) {
    summary.userSkip = userSkip;
    return summary;
  }

  const devices = (await deps.loadDevices()).slice(0, MAX_PUSH_FANOUT);
  const targets: Array<{ row: UnknownRecord; decision: PushSendDecision }> = [];
  for (const device of devices) {
    const decision = decideDevice(device, input.notification, input.localTypeExclusions);
    if (decision.send) targets.push({ row: asRecord(device) ?? {}, decision });
    else bump(summary.skipped, decision.reason);
  }
  if (targets.length === 0) return summary;

  const message = await deps.buildMessage();
  const boundMs = deps.settleBoundMs ?? PUSH_DEVICE_SETTLE_BOUND_MS;
  summary.attempted = targets.length;

  await Promise.all(
    targets.map(async ({ row, decision }) => {
      const result = await settleWithin(
        () =>
          decision.transport === "apns"
            ? deps.sendApns(decision.apnsToken, message)
            : deps.sendWebPush(decision.subscription, message),
        boundMs,
      );
      if (result.sent) {
        summary.sent += 1;
        return;
      }
      if (isDefinitivelyGone(decision.transport, result)) {
        try {
          if (await deps.pruneDevice(row)) {
            summary.pruned += 1;
            deps.log?.("push_device_pruned", { transport: decision.transport, status: result.status });
          } else {
            deps.log?.("push_device_prune_skipped_row_changed", { transport: decision.transport });
          }
        } catch (err) {
          summary.pruneFailed += 1;
          deps.log?.("push_device_prune_failed", { transport: decision.transport, err });
        }
        return;
      }
      const failure = failureKey(result);
      bump(summary.failed, failure);
      deps.log?.("push_send_failed", { transport: decision.transport, failure, status: result.status });
    }),
  );
  return summary;
}
