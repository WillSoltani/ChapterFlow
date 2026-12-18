/**
 * W1-BE-PROFILE-PREFS stage 2 — the 30-day reading history that
 * `GET /book/me/streak` returns as `consistencyLast30`, and the zone its dates
 * are in (`consistencyTimezone`).
 *
 * Pure: no `server-only`, no AWS. The route reads the rows (streak-repo.ts
 * `listReadingDaysInRange`) and the settings, and this core decides the body.
 *
 * Day keys (W2-BE-READING-DAY, OD-29). The window ends at today in the zone the
 * route resolved by the shared rule (`reading-day-core.ts`
 * resolveReadingDayZone: the request `timezone`, then the streak row's stored
 * `lastActiveTimezone`, then "UTC"), and `consistencyTimezone` reports that
 * same zone, so the reported zone is always the one the dates were computed
 * in. The window and the minutes rule are reading-day-core's
 * (windowDayKeysEndingAt, dailyReadingMinutes), the same helpers the dashboard's
 * `readingDayToday` / `todayReadingMinutes` use, so the two routes agree for
 * the same zone and instant. (Before W2 the window was pinned to a "UTC"
 * constant; the response shape did not change.)
 *
 * Honesty rules (brief invariants 7-10):
 *   - `null` when the server did not record reading days for this user (the
 *     writer's own `saveReadingHistory` rule), because it cannot vouch for zeros.
 *   - `minutesRead` is 0 only when no activity is recorded for the date; any
 *     activity above 0 ms reports at least 1 minute.
 *   - Never the stored numeric `consistencyLast30` count on the streak row,
 *     which shares the name.
 */

import {
  dailyReadingMinutes,
  localDayKey,
  READING_DAY_WINDOW_DAYS,
  resolveIanaZone,
  windowBoundsEndingAt,
  windowDayKeysEndingAt,
} from "./reading-day-core";

export const CONSISTENCY_WINDOW_DAYS = READING_DAY_WINDOW_DAYS;

export type StreakHistoryDay = { date: string; minutesRead: number };

/** One stored `READINGDAY#<dayKey>` row, reduced to what the history needs. */
export type ReadingDayActivityRecord = { dayKey: string; totalActiveMs: number };

export type StreakHistory = {
  consistencyLast30: StreakHistoryDay[] | null;
  consistencyTimezone: string;
};

/**
 * The canonical name of an already-resolved zone. A zone the shared rule would
 * not accept is a caller bug: it is refused, never reported as the zone the
 * dates are in.
 */
function requireResolvedZone(timezone: string): string {
  const resolved = resolveIanaZone(timezone);
  if (resolved === null) {
    throw new RangeError(`the history zone must be a resolved IANA zone, got "${timezone}"`);
  }
  return resolved;
}

/** Today's calendar date (YYYY-MM-DD) in the resolved zone `timezone`. */
export function consistencyTodayDayKey(now: Date, timezone: string): string {
  return localDayKey(now, requireResolvedZone(timezone));
}

/**
 * The window's day keys, oldest first, ending at `todayDayKey`: exactly
 * `CONSISTENCY_WINDOW_DAYS` unique consecutive dates.
 */
export function consistencyWindowDayKeys(todayDayKey: string): string[] {
  return windowDayKeysEndingAt(todayDayKey, CONSISTENCY_WINDOW_DAYS);
}

/** The inclusive first and last day keys of the window ending at `todayDayKey`. */
export function consistencyWindowBounds(todayDayKey: string): {
  startDayKey: string;
  endDayKey: string;
} {
  return windowBoundsEndingAt(todayDayKey, CONSISTENCY_WINDOW_DAYS);
}

/**
 * Whether the reading-session writer records `READINGDAY` rows for a user with
 * these stored settings. Mirrors `me/reading-sessions/route.ts` exactly:
 * `privacy?.saveReadingHistory ?? true`, then a truthiness check.
 */
export function isReadingHistoryRecorded(settings: unknown): boolean {
  const privacy =
    settings !== null && typeof settings === "object"
      ? (settings as Record<string, unknown>).privacy
      : undefined;
  const saveReadingHistory =
    privacy !== null && typeof privacy === "object"
      ? (privacy as Record<string, unknown>).saveReadingHistory
      : undefined;
  return Boolean(saveReadingHistory ?? true);
}

/**
 * The 30-day history, or `null` when the server did not record reading days.
 * `saveReadingHistory` is the raw stored `settings.privacy.saveReadingHistory`
 * value; the writer's rule decides whether it was recording.
 */
export function buildConsistencyLast30(
  todayDayKey: string,
  readingDayRecords: ReadonlyArray<ReadingDayActivityRecord>,
  options: { saveReadingHistory: unknown },
): StreakHistoryDay[] | null {
  // Validate today first: a malformed key is refused even when history is off.
  consistencyWindowDayKeys(todayDayKey);
  if (!isReadingHistoryRecorded({ privacy: { saveReadingHistory: options.saveReadingHistory } })) {
    return null;
  }
  return dailyReadingMinutes(todayDayKey, readingDayRecords, CONSISTENCY_WINDOW_DAYS);
}

/**
 * The two response fields. `todayDayKey` must be `consistencyTodayDayKey(now,
 * timezone)` for the same resolved `timezone`, which is what is reported.
 */
export function buildStreakHistory(
  todayDayKey: string,
  readingDayRecords: ReadonlyArray<ReadingDayActivityRecord>,
  options: { saveReadingHistory: unknown; timezone: string },
): StreakHistory {
  const consistencyTimezone = requireResolvedZone(options.timezone);
  return {
    consistencyLast30: buildConsistencyLast30(todayDayKey, readingDayRecords, options),
    consistencyTimezone,
  };
}
