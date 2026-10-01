/**
 * W2-BE-READING-DAY (OD-29): the reader's own day.
 *
 * One rule, shared by every route that files or reports reading minutes by
 * date (`me/reading-sessions`, `me/dashboard`, `me/streak`):
 *
 *   1. An accepted zone is a string of at most 64 characters naming an IANA
 *      zone the runtime's `Intl` accepts. A numeric offset (`+05:00`, `-0400`,
 *      `UTC+2`) is not an IANA name and is rejected by pattern, even where a
 *      newer ICU would accept it. The zone used and reported is the name
 *      `Intl` resolves it to (`america/toronto` -> `America/Toronto`; on
 *      Node 20.20.2 `Asia/Kolkata` -> `Asia/Calcutta`), so a reported zone can
 *      differ from the string the client sent.
 *   2. Precedence: a valid request zone, then the reader's stored zone (the
 *      streak row's `lastActiveTimezone`), then `"UTC"`. Invalid is absent.
 *   3. (Route-level) the stored-zone read never creates a row, and a failed
 *      read falls through to `"UTC"`.
 *   4. No key depends on the server process's own time zone: dates come from
 *      `Intl.DateTimeFormat#formatToParts` in an explicit zone, never from
 *      `Date` local getters.
 *
 * Pure: no `server-only`, no AWS. `errors.ts` has no imports.
 */

import { BookApiError } from "./errors";

export const READING_DAY_FALLBACK_TIMEZONE = "UTC";
export const READING_DAY_TIMEZONE_MAX_LENGTH = 64;
export const READING_DAY_WINDOW_DAYS = 30;

const MINUTE_MS = 60_000;
const DAY_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * A numeric UTC offset in any of its usual spellings: a leading sign or digit
 * (`+05:00`, `-0400`, `−05:00`, `0530`), or a UTC/GMT/UT/Z prefix
 * followed by a sign (`UTC+2`, `GMT-05:00`). IANA zone names start with a
 * letter; the `Etc/GMT+5` style names stay accepted because they do.
 */
const NUMERIC_OFFSET_PATTERN = /^\s*(?:[+\-−\d]|(?:UTC|GMT|UT|Z)\s*[+\-−])/i;

export type ReadingDayZoneSource = "request" | "stored" | "fallback";

export type ResolvedReadingDayZone = {
  /** The canonical zone name the dates are computed in and reported as. */
  timezone: string;
  source: ReadingDayZoneSource;
};

/**
 * The canonical IANA name for `value`, or `null` when `value` is not an
 * accepted zone (not a string, empty, over 64 characters, a numeric offset,
 * or a name `Intl` does not know). Never throws.
 */
export function resolveIanaZone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > READING_DAY_TIMEZONE_MAX_LENGTH) return null;
  if (NUMERIC_OFFSET_PATTERN.test(value)) return null;
  let resolved: unknown;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (typeof resolved !== "string" || resolved.length === 0) return null;
  // Belt and braces: a runtime that canonicalises some input to an offset
  // name is still not giving us an IANA zone.
  if (NUMERIC_OFFSET_PATTERN.test(resolved)) return null;
  return resolved;
}

/** Invariant 2: request zone, then stored zone, then UTC; invalid is absent. */
export function resolveReadingDayZone(requestZone: unknown, storedZone: unknown): ResolvedReadingDayZone {
  const fromRequest = resolveIanaZone(requestZone);
  if (fromRequest !== null) return { timezone: fromRequest, source: "request" };
  const fromStore = resolveIanaZone(storedZone);
  if (fromStore !== null) return { timezone: fromStore, source: "stored" };
  return { timezone: READING_DAY_FALLBACK_TIMEZONE, source: "fallback" };
}

/**
 * The calendar date (YYYY-MM-DD) of `instant` in `timeZone`. `timeZone` must
 * already be resolved (resolveIanaZone / resolveReadingDayZone); an invalid
 * instant or zone throws a RangeError rather than guessing a date.
 */
export function localDayKey(instant: Date, timeZone: string): string {
  if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) {
    throw new RangeError("localDayKey needs a valid instant");
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: "year" | "month" | "day") => parts.find((candidate) => candidate.type === type)?.value ?? "";
  const key = `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
  if (!DAY_KEY_PATTERN.test(key)) {
    throw new RangeError(`localDayKey could not format ${instant.toISOString()} in ${timeZone}`);
  }
  return key;
}

/** The UTC calendar date of `instant` (the admin analytics key space). */
export function utcDayKey(instant: Date): string {
  return localDayKey(instant, "UTC");
}

// ── The 30-date window and the minutes rule ─────────────────────────────────

function dayKeyToUtcMs(dayKey: string): number {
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
 * The `days` consecutive calendar dates ending at `todayDayKey`, oldest
 * first. Pure date arithmetic on the key (UTC getters on a UTC midnight), so
 * it is independent of both the reader's and the process's zone.
 */
export function windowDayKeysEndingAt(todayDayKey: string, days: number = READING_DAY_WINDOW_DAYS): string[] {
  if (!Number.isInteger(days) || days < 1) throw new RangeError(`window length must be a positive integer, got ${days}`);
  const todayMs = dayKeyToUtcMs(todayDayKey);
  const keys: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(todayMs);
    date.setUTCDate(date.getUTCDate() - offset);
    keys.push(date.toISOString().slice(0, 10));
  }
  return keys;
}

/** The inclusive first and last dates of the window ending at `todayDayKey`. */
export function windowBoundsEndingAt(
  todayDayKey: string,
  days: number = READING_DAY_WINDOW_DAYS,
): { startDayKey: string; endDayKey: string } {
  const keys = windowDayKeysEndingAt(todayDayKey, days);
  return { startDayKey: keys[0]!, endDayKey: keys[keys.length - 1]! };
}

/**
 * Minutes to report for a date's recorded activity: 0 only when no activity
 * above 0 ms is recorded, otherwise ceil(ms / 60000), so any activity reports
 * at least 1. (The reading-session response's `trackedMinutesToday` keeps its
 * deployed floor rounding; it is not this rule.)
 */
export function minutesFromActiveMs(totalActiveMs: number): number {
  if (!Number.isFinite(totalActiveMs) || totalActiveMs <= 0) return 0;
  return Math.max(1, Math.ceil(totalActiveMs / MINUTE_MS));
}

/** One stored `READINGDAY#<dayKey>` row, reduced to what the minutes need. */
export type ReadingDayActivity = { dayKey: string; totalActiveMs: number };

export type DailyReadingMinutes = { date: string; minutesRead: number };

function activeMsByDay(rows: ReadonlyArray<ReadingDayActivity>): Map<string, number> {
  const byDay = new Map<string, number>();
  for (const row of rows) {
    const ms = Number.isFinite(row.totalActiveMs) && row.totalActiveMs > 0 ? row.totalActiveMs : 0;
    byDay.set(row.dayKey, (byDay.get(row.dayKey) ?? 0) + ms);
  }
  return byDay;
}

/** The minutes recorded on `dayKey` (the minutes rule over every row with that key). */
export function readingMinutesOnDay(dayKey: string, rows: ReadonlyArray<ReadingDayActivity>): number {
  return minutesFromActiveMs(activeMsByDay(rows).get(dayKey) ?? 0);
}

/**
 * The window ending at `todayDayKey`, one entry per date, oldest first, with
 * the minutes rule applied. Its last entry is `readingMinutesOnDay(today)`,
 * which is what keeps the dashboard and the streak heatmap in agreement.
 */
export function dailyReadingMinutes(
  todayDayKey: string,
  rows: ReadonlyArray<ReadingDayActivity>,
  days: number = READING_DAY_WINDOW_DAYS,
): DailyReadingMinutes[] {
  const byDay = activeMsByDay(rows);
  return windowDayKeysEndingAt(todayDayKey, days).map((date) => ({
    date,
    minutesRead: minutesFromActiveMs(byDay.get(date) ?? 0),
  }));
}

// ── POST /book/me/reading-sessions ──────────────────────────────────────────

export const READING_SESSION_BOOK_ID_MAX_LENGTH = 120;
export const READING_SESSION_DELTA_MS_MIN = 1;
export const READING_SESSION_DELTA_MS_MAX = 60 * 60 * 1000;

export type ReadingSessionRequest = {
  /** Trimmed, 1..120 characters. */
  bookId: string;
  /** Integer, 1..3 600 000. */
  deltaMs: number;
  /**
   * The body's `occurredAt` when it is a non-blank string, else `nowIso`. Kept
   * verbatim as at the base (it is stored as the row's `updatedAt` and
   * `lastActivityAt`), even when it does not parse.
   */
  occurredAt: string;
  /** `occurredAt` parsed, or `nowIso` when it does not parse. Keys the day. */
  occurredInstant: Date;
  /** The raw body `timezone`; resolved by resolveReadingDayZone, never a 400. */
  timezone: unknown;
};

function invalidInput(message: string): BookApiError {
  return new BookApiError(400, "invalid_input", message);
}

/**
 * The reading-session body validation the route calls. Its errors are the
 * base route's, with the base codes and messages (`http.ts`
 * requireBodyObject / requireString / requireInteger, which cannot be
 * imported here because `http.ts` pulls `server-only`). `timezone` adds no
 * error.
 */
export function parseReadingSessionBody(raw: unknown, nowIso: string): ReadingSessionRequest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BookApiError(400, "invalid_json", "Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;

  if (typeof body.bookId !== "string") throw invalidInput("bookId must be a string.");
  const bookId = body.bookId.trim();
  if (bookId.length < 1) throw invalidInput("bookId is required.");
  if (bookId.length > READING_SESSION_BOOK_ID_MAX_LENGTH) throw invalidInput("bookId is too long.");

  const delta = body.deltaMs;
  if (typeof delta !== "number" || !Number.isFinite(delta)) throw invalidInput("deltaMs must be a number.");
  if (delta !== Math.floor(delta)) throw invalidInput("deltaMs must be an integer.");
  if (delta < READING_SESSION_DELTA_MS_MIN || delta > READING_SESSION_DELTA_MS_MAX) {
    throw invalidInput(`deltaMs must be between ${READING_SESSION_DELTA_MS_MIN} and ${READING_SESSION_DELTA_MS_MAX}.`);
  }

  const occurredAt =
    typeof body.occurredAt === "string" && body.occurredAt.trim() ? body.occurredAt : nowIso;
  const parsed = new Date(occurredAt);
  const occurredInstant = Number.isFinite(parsed.getTime()) ? parsed : new Date(nowIso);

  return { bookId, deltaMs: delta, occurredAt, occurredInstant, timezone: body.timezone };
}

export type ReadingSessionDayPlan = {
  /** The `READINGDAY#` date the minutes are filed under: local date in the resolved zone. */
  dayKey: string;
  /** The resolved zone (canonical name), reported as `readingDayTimezone`. */
  readingDayTimezone: string;
  zoneSource: ReadingDayZoneSource;
  /** The UTC date of the same instant, for the admin analytics key space (invariant 9). */
  analyticsDayKey: string;
};

/** Where a reading-session delivery is filed, and the analytics date of the same instant. */
export function planReadingSessionDay(args: {
  occurredInstant: Date;
  requestTimezone: unknown;
  storedTimezone: unknown;
}): ReadingSessionDayPlan {
  const zone = resolveReadingDayZone(args.requestTimezone, args.storedTimezone);
  return {
    dayKey: localDayKey(args.occurredInstant, zone.timezone),
    readingDayTimezone: zone.timezone,
    zoneSource: zone.source,
    analyticsDayKey: utcDayKey(args.occurredInstant),
  };
}
