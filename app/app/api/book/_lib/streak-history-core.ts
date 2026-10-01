/**
 * W1-BE-PROFILE-PREFS stage 2 — the 30-day reading history that
 * `GET /book/me/streak` returns as `consistencyLast30`, and the zone its dates
 * are in (`consistencyTimezone`).
 *
 * Pure: no `server-only`, no AWS. The route reads the rows (streak-repo.ts
 * `listReadingDaysInRange`) and the settings, and this core decides the body.
 *
 * Day keys. The reading-session writer (`me/reading-sessions/route.ts`
 * `toDayKey`) keys `READINGDAY#<YYYY-MM-DD>` rows by the server process's local
 * date, which is UTC on Lambda. The window is therefore computed in
 * `CONSISTENCY_TIMEZONE`, and the route reports that same constant, so the
 * reported zone is always the one the dates were computed in. W2-BE-READING-DAY
 * (OD-29) moves the window to the reader's zone by changing this value, not the
 * response shape.
 *
 * Honesty rules (brief invariants 7-10):
 *   - `null` when the server did not record reading days for this user (the
 *     writer's own `saveReadingHistory` rule), because it cannot vouch for zeros.
 *   - `minutesRead` is 0 only when no activity is recorded for the date; any
 *     activity above 0 ms reports at least 1 minute.
 *   - Never the stored numeric `consistencyLast30` count on the streak row,
 *     which shares the name.
 */

export const CONSISTENCY_TIMEZONE = "UTC";
export const CONSISTENCY_WINDOW_DAYS = 30;

const MINUTE_MS = 60_000;
const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export type StreakHistoryDay = { date: string; minutesRead: number };

/** One stored `READINGDAY#<dayKey>` row, reduced to what the history needs. */
export type ReadingDayActivityRecord = { dayKey: string; totalActiveMs: number };

export type StreakHistory = {
  consistencyLast30: StreakHistoryDay[] | null;
  consistencyTimezone: string;
};

/** Today's calendar date (YYYY-MM-DD) in `CONSISTENCY_TIMEZONE`. */
export function consistencyTodayDayKey(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CONSISTENCY_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: "year" | "month" | "day") =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function parseDayKey(dayKey: string): number {
  const match = DAY_KEY_PATTERN.exec(dayKey);
  if (!match) throw new RangeError(`today must be a YYYY-MM-DD day key, got "${dayKey}"`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const epochMs = Date.UTC(year, month - 1, day);
  const roundTrip = new Date(epochMs);
  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month - 1 ||
    roundTrip.getUTCDate() !== day
  ) {
    throw new RangeError(`today must be a real calendar date, got "${dayKey}"`);
  }
  return epochMs;
}

/**
 * The window's day keys, oldest first, ending at `todayDayKey`: exactly
 * `CONSISTENCY_WINDOW_DAYS` unique consecutive dates.
 */
export function consistencyWindowDayKeys(todayDayKey: string): string[] {
  const todayMs = parseDayKey(todayDayKey);
  const keys: string[] = [];
  for (let offset = CONSISTENCY_WINDOW_DAYS - 1; offset >= 0; offset -= 1) {
    const date = new Date(todayMs);
    date.setUTCDate(date.getUTCDate() - offset);
    keys.push(date.toISOString().slice(0, 10));
  }
  return keys;
}

/** The inclusive first and last day keys of the window ending at `todayDayKey`. */
export function consistencyWindowBounds(todayDayKey: string): {
  startDayKey: string;
  endDayKey: string;
} {
  const keys = consistencyWindowDayKeys(todayDayKey);
  const startDayKey = keys[0];
  const endDayKey = keys[keys.length - 1];
  if (startDayKey === undefined || endDayKey === undefined) {
    throw new RangeError("the consistency window is empty");
  }
  return { startDayKey, endDayKey };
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

function minutesFromActiveMs(totalActiveMs: number): number {
  if (!Number.isFinite(totalActiveMs) || totalActiveMs <= 0) return 0;
  return Math.max(1, Math.ceil(totalActiveMs / MINUTE_MS));
}

/**
 * The 30-day history, or `null` when the server did not record reading days.
 * `saveReadingHistory` is the raw stored `settings.privacy.saveReadingHistory`
 * value; the writer's rule decides whether it was recording.
 */
export function buildConsistencyLast30(
  todayUtcDayKey: string,
  readingDayRecords: ReadonlyArray<ReadingDayActivityRecord>,
  options: { saveReadingHistory: unknown },
): StreakHistoryDay[] | null {
  const windowKeys = consistencyWindowDayKeys(todayUtcDayKey);
  if (!isReadingHistoryRecorded({ privacy: { saveReadingHistory: options.saveReadingHistory } })) {
    return null;
  }
  const activeMsByDay = new Map<string, number>();
  for (const record of readingDayRecords) {
    const ms = Number.isFinite(record.totalActiveMs) && record.totalActiveMs > 0 ? record.totalActiveMs : 0;
    activeMsByDay.set(record.dayKey, (activeMsByDay.get(record.dayKey) ?? 0) + ms);
  }
  return windowKeys.map((date) => ({
    date,
    minutesRead: minutesFromActiveMs(activeMsByDay.get(date) ?? 0),
  }));
}

/** The two response fields, with the zone the window was computed in. */
export function buildStreakHistory(
  todayUtcDayKey: string,
  readingDayRecords: ReadonlyArray<ReadingDayActivityRecord>,
  options: { saveReadingHistory: unknown },
): StreakHistory {
  return {
    consistencyLast30: buildConsistencyLast30(todayUtcDayKey, readingDayRecords, options),
    consistencyTimezone: CONSISTENCY_TIMEZONE,
  };
}
