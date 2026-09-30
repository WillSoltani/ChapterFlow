import "server-only";

import { logger } from "@/lib/logging/logger";
import { DeleteCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import { MAX_PUSH_FANOUT } from "@/app/app/api/book/_lib/device-cap-core";
import { pruneDeviceTokenRow } from "@/app/app/api/book/_lib/device-token-repo";
import { fanOutPush } from "@/app/app/api/book/_lib/push-fanout-core";
import { bookUserPk, notificationSk, nowIso } from "@/app/app/api/book/_lib/keys";
import { getUserSettingsItem, isEmailSuppressed } from "@/app/app/api/book/_lib/repo";
import { sendEmail } from "@/app/app/api/book/_lib/email-service";
import {
  buildUnsubscribeUrl,
  canSendCommercialEmail,
  emailFooter,
  getEmailComplianceConfig,
  isEmailCategoryEnabled,
  reasonLineForCategory,
  signUnsubscribeToken,
  unsubscribeHeaders,
  type EmailCategory,
} from "@/app/app/api/book/_lib/email-compliance";
import type { BookUserNotificationItem, NotificationPreferences } from "@/app/app/api/book/_lib/types";

function isConditionalCheckFailed(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  return (
    rec.name === "ConditionalCheckFailedException" ||
    rec.__type === "ConditionalCheckFailedException"
  );
}

/** Map an in-app notification type to the unsubscribe category for its email. */
function emailCategoryForNotificationType(type: string): EmailCategory {
  if (type.includes("reading_reminder")) return "reading_reminder";
  if (type.includes("streak")) return "streak";
  if (type.includes("welcome_back")) return "welcome_back";
  if (type.includes("digest")) return "weekly_digest";
  return "celebration";
}

type CreateNotificationParams = {
  userId: string;
  type: BookUserNotificationItem["type"];
  title: string;
  body: string;
  metadata?: Record<string, unknown> | undefined;
  userEmail?: string | undefined;
  userName?: string | undefined;
  /**
   * The HUMAN who caused this notification, when one exists (WP-BE-MODERATION-01).
   *
   * Omit it for system- and admin-originated notifications (badges, streaks,
   * quiz results, seasonal events, moderation outcomes, admin segment sends):
   * those have no actor a recipient could have blocked, and passing the
   * recipient's own sub here would be a lie, not a safety measure.
   *
   * When present and different from `userId`, fan-out is refused in BOTH
   * directions if either party blocked the other — see the gate below. Every
   * call site in the ENTIRE repository (no path restriction — r2-m1) is
   * enumerated and classified by `notification-actor-callsites.test.ts`, so
   * this stays a checked claim rather than an asserted one.
   */
  actorUserId?: string | undefined;
  /**
   * A commercial (marketing) send — today only the admin segment blast. Its push
   * channel is delivered only to users with `marketingPush === true`
   * (push-fanout-core.ts; CR2-third-party-extensions-policy-03). The in-app row
   * and email are unchanged. Every call site's classification is pinned by
   * `notification-actor-callsites.test.ts` (W1-BE-INFRA-IAP invariant 9).
   */
  promotional?: boolean | undefined;
};

/**
 * Result of a fan-out attempt. `blockedByActorFilter` is true when the
 * notification was suppressed because of a block — distinct from "delivered
 * nothing because the user disabled every channel".
 */
export type CreateNotificationResult = {
  created: boolean;
  emailSent?: boolean;
  pushSent?: boolean;
  blockedByActorFilter?: boolean;
};

export async function createNotification(
  tableName: string,
  params: CreateNotificationParams
): Promise<CreateNotificationResult> {
  // ── Block filter (WP-BE-MODERATION-01, invariant 2) ─────────────────────────
  // This gate sits ABOVE all three channels — in-app row, email, and push — so
  // there is exactly one place a blocked actor's notification can be stopped and
  // no channel can be added that silently bypasses it. Push is the channel that
  // matters most: the APNs payload carries no sender identity, so the device
  // cannot filter on arrival, and by then the phone has already buzzed — which
  // is the harm. Symmetric by design: a blocked person must not be able to reach
  // the blocker, and the blocker should not receive from someone they blocked.
  if (params.actorUserId && params.actorUserId !== params.userId) {
    const { isBlockedEitherWay } = await import("./block-repo");
    if (await isBlockedEitherWay(tableName, params.actorUserId, params.userId)) {
      return { created: false, emailSent: false, pushSent: false, blockedByActorFilter: true };
    }
  }

  const settings = await getUserSettingsItem(tableName, params.userId);
  const notifPrefs = (settings?.settings?.notifications ?? {}) as Partial<NotificationPreferences>;

  let inAppCreated = false;
  let emailSent = false;

  // In-app notification.
  if (notifPrefs.channels?.inApp !== false) {
    const now = nowIso();
    const notificationId = crypto.randomUUID();

    // Store the actor's opaque sub on the row (CR1-ungated-branch-review-12,
    // invariant 28) ONLY when this is a genuine human-actor-originated
    // notification — present and different from the recipient. A self-actor or
    // an absent actor stores no `actorUserId` field at all, never a fabricated
    // one; this is what lets `deleteActorNotifications` (below) later find and
    // remove exactly the rows a specific blocked person caused.
    const isHumanActor = Boolean(params.actorUserId && params.actorUserId !== params.userId);

    await ddbDoc.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          PK: bookUserPk(params.userId),
          SK: notificationSk(now, notificationId),
          entity: "BOOK_USER_NOTIFICATION",
          userId: params.userId,
          notificationId,
          type: params.type,
          title: params.title,
          body: params.body,
          channel: "in_app",
          readAt: null,
          metadata: params.metadata ?? {},
          createdAt: now,
          ...(isHumanActor ? { actorUserId: params.actorUserId } : {}),
        },
      })
    );
    inAppCreated = true;
  }

  // Email notification (if enabled and email available). These are commercial
  // (engagement) emails, so they carry full CASL/CAN-SPAM compliance: sender
  // identification, reply-to, a postal-address footer, and a working one-click
  // unsubscribe + List-Unsubscribe headers. The gate honors BOTH the master
  // channel toggle AND the per-category preference — `isEmailCategoryEnabled`
  // is the inverse of the unsubscribe route's `applyUnsubscribe`, so a one-click
  // category opt-out actually stops these emails (CASL §6 / CAN-SPAM §5(a)(4)).
  const category = emailCategoryForNotificationType(params.type);
  if (
    notifPrefs.channels?.email === true &&
    isEmailCategoryEnabled(notifPrefs, category) &&
    params.userEmail
  ) {
    const config = await getEmailComplianceConfig();
    // Commercial email requires a sender, a postal address (CASL/CAN-SPAM), AND a
    // live app host for the one-click unsubscribe link. Without all three we skip
    // sending — set SES_SENDER_EMAIL / EMAIL_POSTAL_ADDRESS / CHAPTERFLOW_APP_BASE_URL
    // to enable. This is the SAME kill-switch the cron Lambda's sendCompliantEmail
    // enforces; mirroring it here prevents the app from emitting a non-working
    // unsubscribe link pointing at the dead legacy host. (Transactional email, e.g.
    // trial-ending, uses a separate path and is exempt.) Also skip addresses
    // suppressed by a hard bounce or complaint.
    const canSend = canSendCommercialEmail(config);
    const suppressed = canSend && (await isEmailSuppressed(tableName, params.userEmail));
    if (canSend && !suppressed) {
      const token = signUnsubscribeToken(params.userId, category, config.secret);
      const unsubscribeUrl = buildUnsubscribeUrl(config.appBaseUrl, token);
      const mailto = `mailto:${config.supportAddress}?subject=unsubscribe`;
      const footer = emailFooter({
        config,
        unsubscribeUrl,
        reasonLine: reasonLineForCategory(category),
      });
      const coreHtml = `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px"><h2 style="color:#6366f1">${params.title}</h2><p>${params.body}</p></div>`;
      const result = await sendEmail({
        to: params.userEmail,
        subject: params.title,
        textBody: params.body + footer.text,
        htmlBody: coreHtml + footer.html,
        senderEmail: config.senderName
          ? `${config.senderName} <${config.senderEmail}>`
          : config.senderEmail,
        replyTo: config.supportAddress,
        headers: unsubscribeHeaders(unsubscribeUrl, mailto),
        configurationSet: config.configurationSet,
      });
      emailSent = result.sent;
    }
  }

  // Push notification. Every gate — the push channel, the in-app row written
  // above, the promotional opt-in (`marketingPush`), quiet hours — and the
  // per-device routing, bound and prune decision live in ONE shared core,
  // push-fanout-core.ts, which the hourly cron uses too (W1-BE-INFRA-IAP
  // invariant 3). This branch only supplies the I/O: the device read, the
  // badge, the two transports (push-service.ts) and the conditional prune.
  // Devices are sent to concurrently and each settles within the bound, so one
  // stalled device cannot hold the others or the caller.
  let pushSent = false;
  try {
    const pushService = () => import("@/app/app/api/book/_lib/push-service");
    const summary = await fanOutPush(
      {
        settings: settings?.settings,
        notification: { type: params.type, promotional: params.promotional === true },
        now: new Date(),
        inAppRowWritten: inAppCreated,
      },
      {
        // Bound the fan-out (E4): `Limit` bounds the read; the core also caps
        // the loop at MAX_PUSH_FANOUT for legacy partitions holding more rows.
        loadDevices: async () => {
          const deviceRes = await ddbDoc.send(
            new QueryCommand({
              TableName: tableName,
              KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
              ExpressionAttributeValues: {
                ":pk": bookUserPk(params.userId),
                ":prefix": "DEVICE#",
              },
              Limit: MAX_PUSH_FANOUT,
            })
          );
          return deviceRes.Items ?? [];
        },
        // Badge = unread inbox count (the notification just created is already
        // counted). Best-effort: a count failure must not block the push.
        buildMessage: async () => ({
          type: params.type,
          title: params.title,
          body: params.body,
          metadata: params.metadata,
          badge: await countUnreadNotifications(tableName, params.userId).catch(() => undefined),
        }),
        sendApns: async (apnsToken, message) =>
          (await pushService()).sendApnsNotification(apnsToken, message),
        sendWebPush: async (subscription, message) =>
          (await pushService()).sendPushNotification(subscription, message),
        pruneDevice: (device) => pruneDeviceTokenRow(tableName, params.userId, device),
        log: (event, fields) => logger.warn(event, fields),
      }
    );
    pushSent = summary.sent > 0;
  } catch (e) {
    logger.error("notifications_repo_push_send_failed", { err: e });
  }

  return { created: inAppCreated, emailSent, pushSent };
}

function toNotificationItem(
  userId: string,
  item: Record<string, unknown>
): BookUserNotificationItem {
  return {
    userId,
    notificationId: String(item.notificationId ?? ""),
    type: String(item.type ?? "badge_earned") as BookUserNotificationItem["type"],
    title: String(item.title ?? ""),
    body: String(item.body ?? ""),
    channel: (item.channel as BookUserNotificationItem["channel"]) ?? "in_app",
    readAt: typeof item.readAt === "string" ? item.readAt : null,
    metadata: (item.metadata as Record<string, unknown>) ?? {},
    createdAt: String(item.createdAt ?? ""),
  };
}

export async function listNotifications(
  tableName: string,
  userId: string,
  // Cap on the number of items returned. When omitted, the full partition is
  // paginated so the unread count / read-all sweep cover every notification
  // (a single Query Limit is only a per-page hint and undercounts older items).
  limit?: number
): Promise<BookUserNotificationItem[]> {
  const items: Record<string, unknown>[] = [];
  let lastEvaluatedKey: Record<string, unknown> | undefined;

  do {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": bookUserPk(userId),
          ":prefix": "NOTIF#",
        },
        ScanIndexForward: false,
        ExclusiveStartKey: lastEvaluatedKey,
      })
    );
    items.push(...(res.Items ?? []));
    lastEvaluatedKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (lastEvaluatedKey && (limit === undefined || items.length < limit));

  const capped = limit === undefined ? items : items.slice(0, limit);

  return capped.map((item) => toNotificationItem(userId, item));
}

export interface NotificationsPage {
  items: BookUserNotificationItem[];
  lastEvaluatedKey?: Record<string, unknown> | undefined;
}

/**
 * One logical page of a user's notifications, for the `?limit=&cursor=`
 * contract (WS4-004) — distinct from `listNotifications`'s "follow until we
 * have `limit` items" loop above. That loop's own `QueryCommand` has no
 * `Limit`, so a single 1MB Query page can return far more than the caller's
 * requested cap; the `LastEvaluatedKey` from that call then points PAST every
 * item the page fetched, not after the `limit`-th one, so resuming a "page 2"
 * from it would silently skip items. This function instead puts `Limit` on
 * the `QueryCommand` itself, so DynamoDB — not a client-side slice — decides
 * the page boundary, and its `LastEvaluatedKey` accurately resumes right
 * after the last item this call actually returned.
 */
export async function listNotificationsPage(
  tableName: string,
  userId: string,
  opts: { limit: number; exclusiveStartKey?: Record<string, unknown> | undefined }
): Promise<NotificationsPage> {
  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": bookUserPk(userId),
        ":prefix": "NOTIF#",
      },
      ScanIndexForward: false,
      Limit: opts.limit,
      ExclusiveStartKey: opts.exclusiveStartKey,
    })
  );

  return {
    items: (res.Items ?? []).map((item) => toNotificationItem(userId, item)),
    lastEvaluatedKey: res.LastEvaluatedKey as Record<string, unknown> | undefined,
  };
}

// The notification bell caps its badge at "99+" (see NotificationBell.tsx), so
// an exact lifetime unread count is never displayed. Notifications have no TTL
// and the NOTIF# partition grows for the life of the account, so paginating the
// whole partition with Select:COUNT made the per-poll (60s) read cost O(account
// lifetime). Instead, count unread only within the newest UNREAD_COUNT_SCAN_LIMIT
// items: `Limit` bounds the items DynamoDB reads (RCU), the unread filter is
// applied to that bounded page, and res.Count is the exact unread total below
// the cap or saturates at the cap — exactly what the "99+" badge needs, at O(1)
// read cost regardless of partition size.
//
// Trade-off: unread items older than the newest ~100 are not counted. That only
// undercounts for a user who has read their newest 100+ notifications but left
// older ones unread (atypical), and it errs low — the badge never over-promises.
// If an exact lifetime count is ever needed, switch to a denormalized counter
// maintained on create / markRead / markAll.
const UNREAD_COUNT_SCAN_LIMIT = 100;

export async function countUnreadNotifications(
  tableName: string,
  userId: string
): Promise<number> {
  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      FilterExpression: "attribute_not_exists(readAt) OR readAt = :null",
      ExpressionAttributeValues: {
        ":pk": bookUserPk(userId),
        ":prefix": "NOTIF#",
        ":null": null,
      },
      Select: "COUNT",
      ScanIndexForward: false,
      Limit: UNREAD_COUNT_SCAN_LIMIT,
    })
  );

  return res.Count ?? 0;
}

/**
 * Remove every in-app notification row `userId` received FROM `actorUserId`
 * (CR1-ungated-branch-review-12, invariant 29). Called once, synchronously,
 * from `POST /book/me/blocks` after the block row and any pair-end are
 * durable and BEFORE the 200 — so a blocked partner's pre-block nudges
 * disappear from the blocker's inbox list and unread count by the time the
 * request that placed the block answers.
 *
 * A full partition Query + per-row Delete, not a read-time filter on
 * `listNotificationsPage` / `countUnreadNotifications`: this runs once, at
 * block time — a rare, bounded action — rather than adding a filter cost to
 * every 60-second notification-bell poll for the life of the account (the
 * `NOTIF#` partition has no TTL and only grows). See docs/MODERATION.md.
 *
 * Rows written before this field existed carry no `actorUserId` and are
 * therefore invisible to this scan — a disclosed limit (invariant 31), not
 * silently guessed at.
 */
export async function deleteActorNotifications(
  tableName: string,
  userId: string,
  actorUserId: string
): Promise<void> {
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        FilterExpression: "actorUserId = :actor",
        ExpressionAttributeValues: {
          ":pk": bookUserPk(userId),
          ":prefix": "NOTIF#",
          ":actor": actorUserId,
        },
        ExclusiveStartKey: exclusiveStartKey,
      })
    );
    const rows = (res.Items ?? []) as Array<{ PK: string; SK: string }>;
    for (const row of rows) {
      await ddbDoc.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { PK: row.PK, SK: row.SK },
        })
      );
    }
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
}

export async function markNotificationRead(
  tableName: string,
  userId: string,
  sk: string
): Promise<void> {
  try {
    await ddbDoc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: bookUserPk(userId), SK: sk },
        // Only update an existing notification — without this guard the Update
        // would upsert a phantom NOTIF# row from client-supplied createdAt/id.
        ConditionExpression: "attribute_exists(PK) AND attribute_exists(SK)",
        UpdateExpression: "SET readAt = :now",
        ExpressionAttributeValues: { ":now": nowIso() },
      })
    );
  } catch (error) {
    // No such notification: treat marking a non-existent item as a no-op.
    if (!isConditionalCheckFailed(error)) throw error;
  }
}

export async function markAllNotificationsRead(
  tableName: string,
  userId: string
): Promise<number> {
  // No limit: mark every unread notification, including ones beyond the newest
  // page (a capped read left older items permanently unread).
  const items = await listNotifications(tableName, userId);
  const unread = items.filter((n) => !n.readAt);
  const now = nowIso();

  for (const n of unread) {
    try {
      await ddbDoc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: {
            PK: bookUserPk(userId),
            SK: notificationSk(n.createdAt, n.notificationId),
          },
          // Guard like markNotificationRead: a row whose createdAt/notificationId
          // didn't round-trip cleanly would otherwise upsert a phantom NOTIF#.
          ConditionExpression: "attribute_exists(PK) AND attribute_exists(SK)",
          UpdateExpression: "SET readAt = :now",
          ExpressionAttributeValues: { ":now": now },
        })
      );
    } catch (error) {
      if (!isConditionalCheckFailed(error)) throw error;
    }
  }

  return unread.length;
}
