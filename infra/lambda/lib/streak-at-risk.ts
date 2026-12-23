import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { streakAtRiskEmail } from "./email-templates/streak-at-risk";
import { sendCompliantEmail, type EmailConfig } from "./email-compliance";
import { emailChannelConsented } from "./email-consent";
import { isAccountDeleted } from "./account-status";
import { REMINDER_CONCURRENCY, runWithConcurrency } from "./concurrency";
import type { CronPushSink } from "./cron-push";

type UserSettings = {
  PK: string;
  userId: string;
  settings: {
    notifications?: {
      channels?: { email?: boolean; push?: boolean };
      streakReminderEnabled?: boolean;
    };
    // Streak tracking mode chosen in Settings ("off" | "standard" | "flexible"),
    // persisted by the settings page under settings.extended. Read here so a user
    // who turned streak tracking off is not nudged about an at-risk streak.
    extended?: {
      streakMode?: string;
    };
  };
};

type StreakItem = {
  currentStreak: number;
  lastActiveDate: string | null;
  lastActiveTimezone: string | null;
};

function getTodayInTimezone(tz: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export async function processStreakAtRisk(
  ddb: DynamoDBDocumentClient,
  ses: SESv2Client,
  tableName: string,
  config: EmailConfig,
  userItems: UserSettings[],
  push?: CronPushSink,
): Promise<{ sent: number; skipped: number }> {
  // Per-user streak-at-risk nudge: streak Get → dedup Get → in-app notification →
  // best-effort email → dedup marker. Processed with bounded concurrency below
  // instead of a serial per-user await-chain so a large streak cohort can't push
  // the cron past its timeout and drop the tail. Errors are isolated per user
  // ("error") so one bad user can't abort the whole pass.
  async function processUser(item: UserSettings): Promise<"sent" | "skipped" | "error"> {
    const notifications = item.settings?.notifications;
    if (notifications?.streakReminderEnabled === false) {
      return "skipped";
    }

    // L79 defense-in-depth: honor "Streak mode = Off" even if a stale
    // streakReminderEnabled=true survives (e.g. a user who disabled streak
    // tracking before that toggle was coupled to it, or a settings write race).
    // Server-side streak accrual keeps the STREAK record alive regardless of
    // mode, so without this such a user would keep getting at-risk nudges.
    if (item.settings?.extended?.streakMode === "off") {
      return "skipped";
    }

    const userId = item.PK.replace("BOOKUSER#", "");

    try {
      // Get streak state
      const streakResult = await ddb.send(
        new GetCommand({
          TableName: tableName,
          Key: { PK: item.PK, SK: "STREAK" },
        }),
      );
      const streak = streakResult.Item as StreakItem | undefined;
      if (!streak || !streak.currentStreak || streak.currentStreak < 2 || !streak.lastActiveDate) {
        return "skipped";
      }

      // Check if last active date is today (already active, no risk)
      // Use the user's timezone so the comparison matches how lastActiveDate was stored
      const tz = streak.lastActiveTimezone || "UTC";
      const today = getTodayInTimezone(tz);
      if (streak.lastActiveDate === today) {
        return "skipped";
      }

      // Check if already sent today
      const dedupKey = `NUDGE_SENT#streak_at_risk#${today}`;
      const dedupResult = await ddb.send(
        new GetCommand({ TableName: tableName, Key: { PK: item.PK, SK: dedupKey } }),
      );
      if (dedupResult.Item) {
        return "skipped";
      }

      // Calculate hours remaining (streak resets at midnight in user's timezone)
      let hoursRemaining = 6; // default
      try {
        const nowInTz = new Date().toLocaleTimeString("en-US", { timeZone: tz, hour12: false });
        const currentHour = parseInt(nowInTz.split(":")[0], 10);
        hoursRemaining = Math.max(0, 24 - currentHour);
      } catch {}

      // Only send if within the last 8 hours of the day
      if (hoursRemaining > 8) {
        return "skipped";
      }

      if (await isAccountDeleted(ddb, tableName, item.PK)) return "skipped";

      // Write in-app notification
      const notifId = crypto.randomUUID();
      const now = new Date().toISOString();
      const title = `Your ${streak.currentStreak}-day streak is at risk`;
      const body = `You have ${hoursRemaining} hours to complete a chapter and keep your streak alive.`;
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            PK: item.PK,
            SK: `NOTIF#${now}#${notifId}`,
            entity: "BOOK_USER_NOTIFICATION",
            userId,
            notificationId: notifId,
            type: "streak_at_risk",
            title,
            body,
            channel: "in_app",
            readAt: null,
            createdAt: now,
          },
        }),
      );

      // Push the same nudge (the in-app row above was written in this pass).
      // Shared gate + payload builder via cron-push; streak_at_risk is in the
      // iOS local-type set, so it reaches web rows only. Never throws.
      await push?.push({
        pk: item.PK,
        settings: item.settings,
        notification: { type: "streak_at_risk", title, body },
        inAppRowWritten: true,
      });

      // Send email notification
      if (emailChannelConsented(notifications)) {
        try {
          const profileResult = await ddb.send(
            new GetCommand({ TableName: tableName, Key: { PK: item.PK, SK: "PROFILE" } }),
          );
          const email = (profileResult.Item as { email?: string })?.email;
          const name = (profileResult.Item as { displayName?: string })?.displayName ?? "Reader";
          if (email) {
            const tpl = streakAtRiskEmail({
              name,
              currentStreak: streak.currentStreak,
              hoursRemaining,
              appBaseUrl: config.appBaseUrl,
            });
            await sendCompliantEmail(ses, ddb, tableName, config, {
              to: email,
              userId,
              category: "streak",
              subject: tpl.subject,
              textBody: tpl.textBody,
              htmlBody: tpl.htmlBody,
            });
          }
        } catch (err) {
          console.error(`[streak-at-risk] Failed to send email for ${userId}:`, err);
        }
      }

      // Write dedup marker
      const ttl = Math.floor(Date.now() / 1000) + 2 * 86400;
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: { PK: item.PK, SK: dedupKey, entity: "NUDGE_DEDUP", createdAt: new Date().toISOString(), ttl },
        }),
      );

      return "sent";
    } catch (err) {
      console.error(`[streak-at-risk] nudge failed for ${userId}:`, err);
      return "error";
    }
  }

  const outcomes = await runWithConcurrency(userItems, REMINDER_CONCURRENCY, processUser);
  const sent = outcomes.filter((o) => o === "sent").length;
  const skipped = outcomes.filter((o) => o === "skipped").length;
  return { sent, skipped };
}
