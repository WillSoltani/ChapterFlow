import "server-only";

// Implements §2.2 Streak Shield purchase and §2.1 streak state read.

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { bookOk, requireBodyObject, requireString, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getUserSettingsItem } from "@/app/app/api/book/_lib/repo";
import {
  getOrCreateStreak,
  listReadingDaysInRange,
  purchaseStreakShield,
  STREAK_MILESTONES,
} from "@/app/app/api/book/_lib/streak-repo";
import {
  buildStreakHistory,
  consistencyTodayDayKey,
  consistencyWindowBounds,
  isReadingHistoryRecorded,
} from "@/app/app/api/book/_lib/streak-history-core";
import { resolveReadingDayZone } from "@/app/app/api/book/_lib/reading-day-core";

export const runtime = "nodejs";

/** GET — Read current streak state */
export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const streak = await getOrCreateStreak(tableName, user.sub);

    // The reader's zone (W2-BE-READING-DAY, OD-29): the request `timezone`,
    // then the stored zone on the row read above (no extra read), then UTC.
    // An invalid zone on either side is absent, never a 4xx or 5xx.
    const zone = resolveReadingDayZone(
      new URL(req.url).searchParams.get("timezone"),
      streak.lastActiveTimezone
    );

    // 30-day reading history (read-only), ending at today in that zone. The
    // READINGDAY rows exist only while the reading-session writer records
    // them, so when it does not, the history is null rather than 30 unvouched
    // zeros.
    const settingsItem = await getUserSettingsItem(tableName, user.sub);
    const today = consistencyTodayDayKey(new Date(), zone.timezone);
    const { startDayKey, endDayKey } = consistencyWindowBounds(today);
    const recorded = isReadingHistoryRecorded(settingsItem?.settings);
    const readingDays = recorded
      ? await listReadingDaysInRange(tableName, user.sub, startDayKey, endDayKey)
      : [];
    const history = buildStreakHistory(today, readingDays, {
      saveReadingHistory: recorded,
      timezone: zone.timezone,
    });

    // Find next milestone
    const nextMilestone = STREAK_MILESTONES.find(
      (m) => m.days > streak.currentStreak
    );

    return bookOk({
      currentStreak: streak.currentStreak,
      longestStreak: streak.longestStreak,
      lastActiveDate: streak.lastActiveDate,
      shieldsHeld: streak.streakShieldsHeld,
      consistencyScore: Math.min(100, Math.round((streak.consistencyLast30 / 30) * 100)),
      // The day array or null, never the stored numeric count of the same name.
      consistencyLast30: history.consistencyLast30,
      consistencyTimezone: history.consistencyTimezone,
      nextMilestone: nextMilestone
        ? {
            days: nextMilestone.days,
            ip: nextMilestone.ip,
            daysRemaining: nextMilestone.days - streak.currentStreak,
          }
        : null,
      milestonesReached: streak.milestonesReached,
    });
  });
}

/** POST — Purchase a Streak Shield (100 IP, max 3 held) */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();

    let action = "purchase_shield";
    const hasExplicitBody = req.body !== null;
    const bodyText = await req.text();
    if (hasExplicitBody) {
      let bodyRaw: unknown;
      try {
        bodyRaw = JSON.parse(bodyText) as unknown;
      } catch {
        throw new BookApiError(
          400,
          "invalid_json",
          "Request body must be valid JSON."
        );
      }
      const body = requireBodyObject(bodyRaw);
      action = requireString(body.action, "action", { maxLength: 50 });
    }

    if (action !== "purchase_shield") {
      throw new BookApiError(400, "invalid_action", `Unknown action: ${action}`);
    }

    const tableName = await getBookTableName();
    const result = await purchaseStreakShield(tableName, user.sub);

    if (!result.purchased) {
      const message =
        result.error === "shields_full"
          ? "You already hold the maximum of 3 Streak Shields."
          : "Insufficient Insight Points balance.";
      throw new BookApiError(400, result.error ?? "purchase_failed", message);
    }

    return bookOk({
      shieldsHeld: result.shieldsHeld,
      balance: result.balance,
      message: "Streak Shield purchased. It will automatically protect your streak if you miss a day.",
    });
  });
}
