// W2-BE-READING-DAY (OD-29) — the reading-day rule every route in the package
// shares: which IANA zone a reading minute is filed in, the local date of an
// instant in that zone, the 30-date window, the minutes rule, and the
// reading-session body validation the route calls.
//
// Every assertion here must hold under any server process zone. The package
// lanes run this file under TZ=UTC and TZ=Pacific/Kiritimati (UTC+14), so a
// key built from Date getters or toISOString().slice(0, 10) on a local date
// fails under one of them (red-team target D).
//
// ICU note (Node 20.20.2, ~/cf-wt/_scratch/W2-BE-READING-DAY/lead/icu-probe.txt):
// `Asia/Kolkata` resolves to `Asia/Calcutta`, so a reported zone name is only
// asserted for America/Toronto, Asia/Tokyo, Pacific/Kiritimati and
// Pacific/Pago_Pago, which resolve to themselves. Kolkata is used for date
// bucketing only, and no alias's canonical name is asserted.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "./errors";
import {
  READING_DAY_FALLBACK_TIMEZONE,
  READING_DAY_TIMEZONE_MAX_LENGTH,
  READING_DAY_WINDOW_DAYS,
  dailyReadingMinutes,
  localDayKey,
  minutesFromActiveMs,
  parseReadingSessionBody,
  planReadingSessionDay,
  readingMinutesOnDay,
  resolveIanaZone,
  resolveReadingDayZone,
  utcDayKey,
  windowBoundsEndingAt,
  windowDayKeysEndingAt,
} from "./reading-day-core";

const at = (iso: string) => new Date(iso);

// ── A. Request-zone bucketing ────────────────────────────────────────────────

describe("A. localDayKey", () => {
  test("localDayKey files 2026-09-27T02:30Z under 2026-09-26 in America/Toronto and 2026-09-26T16:00Z under 2026-09-27 in Asia/Tokyo", () => {
    assert.equal(localDayKey(at("2026-09-27T02:30:00.000Z"), "America/Toronto"), "2026-09-26");
    assert.equal(localDayKey(at("2026-09-26T16:00:00.000Z"), "Asia/Tokyo"), "2026-09-27");
    // The same instants in UTC, so the zone (not the process) moved the date.
    assert.equal(localDayKey(at("2026-09-27T02:30:00.000Z"), "UTC"), "2026-09-27");
    assert.equal(localDayKey(at("2026-09-26T16:00:00.000Z"), "UTC"), "2026-09-26");
  });

  test("a half-hour zone (Asia/Kolkata, UTC+05:30) changes date on the half hour", () => {
    // 18:29:59Z is 23:59:59 IST; 18:30Z is 00:00 IST the next day.
    assert.equal(localDayKey(at("2026-09-26T18:29:59.999Z"), "Asia/Kolkata"), "2026-09-26");
    assert.equal(localDayKey(at("2026-09-26T18:30:00.000Z"), "Asia/Kolkata"), "2026-09-27");
    // A whole-hour offset would put 18:00Z on the other side of midnight.
    assert.equal(localDayKey(at("2026-09-26T18:00:00.000Z"), "Asia/Kolkata"), "2026-09-26");
  });

  test("America/Toronto across the 2026-11-01 DST change (EDT UTC-4 to EST UTC-5)", () => {
    // Before the change the local midnight of 2026-11-01 is 04:00Z.
    assert.equal(localDayKey(at("2026-11-01T03:59:59.999Z"), "America/Toronto"), "2026-10-31");
    assert.equal(localDayKey(at("2026-11-01T04:00:00.000Z"), "America/Toronto"), "2026-11-01");
    // After the change (06:00Z is 01:00 EST) the local midnight of 2026-11-02 is 05:00Z.
    assert.equal(localDayKey(at("2026-11-02T04:59:59.999Z"), "America/Toronto"), "2026-11-01");
    assert.equal(localDayKey(at("2026-11-02T05:00:00.000Z"), "America/Toronto"), "2026-11-02");
  });

  test("the extreme zones: Pacific/Kiritimati (UTC+14) and Pacific/Pago_Pago (UTC-11)", () => {
    assert.equal(localDayKey(at("2026-09-26T10:00:00.000Z"), "Pacific/Kiritimati"), "2026-09-27");
    assert.equal(localDayKey(at("2026-09-26T10:00:00.000Z"), "Pacific/Pago_Pago"), "2026-09-25");
  });

  test("utcDayKey is the UTC calendar date, whatever the process zone", () => {
    assert.equal(utcDayKey(at("2026-09-27T02:30:00.000Z")), "2026-09-27");
    assert.equal(utcDayKey(at("2026-09-26T23:59:59.999Z")), "2026-09-26");
    assert.equal(utcDayKey(at("2026-09-26T12:00:00.000Z")), "2026-09-26");
  });

  test("localDayKey refuses an invalid instant or an unresolved zone instead of guessing", () => {
    assert.throws(() => localDayKey(new Date("not a date"), "UTC"), RangeError);
    assert.throws(() => localDayKey(at("2026-09-26T12:00:00.000Z"), "Mars/Base"), RangeError);
  });
});

// ── B. Validation and canonicalisation ───────────────────────────────────────

describe("B. resolveIanaZone", () => {
  test("offset, unknown, over-long and non-string zones are treated as absent", () => {
    const rejected: unknown[] = [
      // numeric offsets: not IANA names, rejected by pattern even if Intl accepted them
      "+05:00",
      "-0400",
      "+0530",
      "−05:00",
      "UTC+2",
      "UTC-05:00",
      "GMT+9",
      "utc+2",
      "+14",
      "-11:00",
      // unknown or empty
      "Mars/Base",
      "",
      "Not a zone",
      // over-long (65 characters, even though it starts like a real name)
      `America/${"x".repeat(READING_DAY_TIMEZONE_MAX_LENGTH - "America/".length + 1)}`,
      // non-strings
      undefined,
      null,
      0,
      330,
      -240,
      true,
      {},
      ["America/Toronto"],
      { timeZone: "America/Toronto" },
    ];
    for (const value of rejected) {
      assert.equal(resolveIanaZone(value), null, `expected ${JSON.stringify(value)} to be treated as absent`);
    }
  });

  test("numeric offsets are rejected by pattern even when the runtime's Intl accepts them (newer ICU)", () => {
    // Node 20.20.2's ICU throws on "+05:00", so simulate a runtime that
    // accepts offsets and reports them back as the zone name. Only the
    // explicit pattern stands between such a runtime and an offset "zone".
    const RealDateTimeFormat = Intl.DateTimeFormat;
    const offsets = new Set(["+05:00", "-0400", "UTC+2", "GMT-05:00"]);
    function OffsetAcceptingDateTimeFormat(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
      const zone = options?.timeZone;
      if (zone !== undefined && offsets.has(zone)) {
        const real = new RealDateTimeFormat(locales, { ...options, timeZone: "UTC" });
        return {
          resolvedOptions: () => ({ ...real.resolvedOptions(), timeZone: zone }),
          formatToParts: (date?: Date | number) => real.formatToParts(date),
          format: (date?: Date | number) => real.format(date),
        };
      }
      return new RealDateTimeFormat(locales, options);
    }
    const intl = Intl as unknown as { DateTimeFormat: unknown };
    intl.DateTimeFormat = OffsetAcceptingDateTimeFormat;
    try {
      // The simulation is live: Intl now "accepts" the offset.
      assert.equal(new Intl.DateTimeFormat("en-US", { timeZone: "+05:00" }).resolvedOptions().timeZone, "+05:00");
      for (const offset of offsets) {
        assert.equal(resolveIanaZone(offset), null, offset);
      }
      assert.deepEqual(resolveReadingDayZone("+05:00", "UTC+2"), { timezone: "UTC", source: "fallback" });
      // Real names still resolve through the simulated runtime.
      assert.equal(resolveIanaZone("America/Toronto"), "America/Toronto");
    } finally {
      intl.DateTimeFormat = RealDateTimeFormat;
    }
  });

  test("the 64-character limit is inclusive, and enforced before Intl is asked", () => {
    assert.equal(READING_DAY_TIMEZONE_MAX_LENGTH, 64);
    // No real zone name is that long, so simulate a runtime that accepts any
    // "Region/..." name: only the length rule can then reject one.
    const RealDateTimeFormat = Intl.DateTimeFormat;
    function PermissiveDateTimeFormat(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
      const zone = options?.timeZone;
      if (zone !== undefined && zone.startsWith("Region/")) {
        const real = new RealDateTimeFormat(locales, { ...options, timeZone: "UTC" });
        return {
          resolvedOptions: () => ({ ...real.resolvedOptions(), timeZone: zone }),
          formatToParts: (date?: Date | number) => real.formatToParts(date),
          format: (date?: Date | number) => real.format(date),
        };
      }
      return new RealDateTimeFormat(locales, options);
    }
    const exactly64 = `Region/${"x".repeat(64 - "Region/".length)}`;
    const length65 = `${exactly64}x`;
    assert.equal(exactly64.length, 64);
    assert.equal(length65.length, 65);
    const intl = Intl as unknown as { DateTimeFormat: unknown };
    intl.DateTimeFormat = PermissiveDateTimeFormat;
    try {
      assert.equal(resolveIanaZone(exactly64), exactly64);
      assert.equal(resolveIanaZone(length65), null);
      assert.equal(resolveIanaZone(`${exactly64}${"x".repeat(500)}`), null);
    } finally {
      intl.DateTimeFormat = RealDateTimeFormat;
    }
  });

  test("the reported zone is the canonical name", () => {
    assert.equal(resolveIanaZone("America/Toronto"), "America/Toronto");
    assert.equal(resolveIanaZone("america/toronto"), "America/Toronto");
    assert.equal(resolveIanaZone("Asia/Tokyo"), "Asia/Tokyo");
    assert.equal(resolveIanaZone("asia/tokyo"), "Asia/Tokyo");
    assert.equal(resolveIanaZone("Pacific/Kiritimati"), "Pacific/Kiritimati");
    assert.equal(resolveIanaZone("Pacific/Pago_Pago"), "Pacific/Pago_Pago");
    assert.equal(resolveIanaZone("UTC"), "UTC");
  });

  test("a zone that resolves under another name is accepted and still buckets by its own rules", () => {
    // Do not assert the alias's name (it varies by ICU build); assert only that
    // it is accepted and that its date math is the half-hour zone's.
    const kolkata = resolveIanaZone("Asia/Kolkata");
    assert.equal(typeof kolkata, "string");
    assert.equal(localDayKey(at("2026-09-26T18:30:00.000Z"), kolkata!), "2026-09-27");
  });
});

// ── C. Precedence ────────────────────────────────────────────────────────────

describe("C. resolveReadingDayZone", () => {
  test("absent timezone uses the stored lastActiveTimezone, then UTC", () => {
    assert.deepEqual(resolveReadingDayZone(undefined, "Asia/Tokyo"), {
      timezone: "Asia/Tokyo",
      source: "stored",
    });
    assert.deepEqual(resolveReadingDayZone(undefined, null), {
      timezone: READING_DAY_FALLBACK_TIMEZONE,
      source: "fallback",
    });
    assert.equal(READING_DAY_FALLBACK_TIMEZONE, "UTC");
  });

  test("a valid request zone wins over the stored zone", () => {
    assert.deepEqual(resolveReadingDayZone("America/Toronto", "Asia/Tokyo"), {
      timezone: "America/Toronto",
      source: "request",
    });
  });

  test("an invalid request zone is absent, and so is an invalid stored zone", () => {
    assert.deepEqual(resolveReadingDayZone("+05:00", "Asia/Tokyo"), {
      timezone: "Asia/Tokyo",
      source: "stored",
    });
    assert.deepEqual(resolveReadingDayZone("Mars/Base", "garbage"), {
      timezone: "UTC",
      source: "fallback",
    });
    assert.deepEqual(resolveReadingDayZone(42, "-0400"), { timezone: "UTC", source: "fallback" });
  });

  test("a stored literal \"UTC\" (what quiz submit stores when no zone is sent) is a real stored zone", () => {
    assert.deepEqual(resolveReadingDayZone(undefined, "UTC"), { timezone: "UTC", source: "stored" });
  });

  test("planReadingSessionDay: local key in the resolved zone, analytics key in UTC", () => {
    const instant = at("2026-09-27T02:30:00.000Z");
    assert.deepEqual(
      planReadingSessionDay({ occurredInstant: instant, requestTimezone: "America/Toronto", storedTimezone: null }),
      { dayKey: "2026-09-26", readingDayTimezone: "America/Toronto", zoneSource: "request", analyticsDayKey: "2026-09-27" },
    );
    const tokyoInstant = at("2026-09-26T16:00:00.000Z");
    assert.deepEqual(
      planReadingSessionDay({ occurredInstant: tokyoInstant, requestTimezone: undefined, storedTimezone: "Asia/Tokyo" }),
      { dayKey: "2026-09-27", readingDayTimezone: "Asia/Tokyo", zoneSource: "stored", analyticsDayKey: "2026-09-26" },
    );
    assert.deepEqual(
      planReadingSessionDay({ occurredInstant: at("2026-09-26T12:00:00.000Z"), requestTimezone: "UTC+2", storedTimezone: "nope" }),
      { dayKey: "2026-09-26", readingDayTimezone: "UTC", zoneSource: "fallback", analyticsDayKey: "2026-09-26" },
    );
  });
});

// ── Reading-session body validation (the function the route calls) ──────────

describe("parseReadingSessionBody", () => {
  const NOW = "2026-09-27T12:00:00.000Z";

  function expectBookApiError(fn: () => unknown, status: number, code: string, message: string) {
    assert.throws(fn, (error: unknown) => {
      assert.ok(error instanceof BookApiError, `expected BookApiError, got ${String(error)}`);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      assert.equal(error.message, message);
      return true;
    });
  }

  test("accepts the web body (no zone) and keeps the base field meanings", () => {
    const parsed = parseReadingSessionBody(
      { bookId: "  book-1 ", chapterId: "book-1-ch01", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z" },
      NOW,
    );
    assert.equal(parsed.bookId, "book-1");
    assert.equal(parsed.deltaMs, 60000);
    assert.equal(parsed.occurredAt, "2026-09-27T02:30:00.000Z");
    assert.equal(parsed.occurredInstant.toISOString(), "2026-09-27T02:30:00.000Z");
    assert.equal(parsed.timezone, undefined);
  });

  test("carries the raw timezone for resolution and never rejects on it", () => {
    for (const timezone of ["America/Toronto", "+05:00", "Mars/Base", 42, null, "x".repeat(500)]) {
      const parsed = parseReadingSessionBody({ bookId: "b", deltaMs: 1, timezone }, NOW);
      assert.equal(parsed.timezone, timezone);
    }
  });

  test("absent or blank occurredAt uses now; an unparseable one keeps the string but keys by now (as at the base)", () => {
    const absent = parseReadingSessionBody({ bookId: "b", deltaMs: 1 }, NOW);
    assert.equal(absent.occurredAt, NOW);
    assert.equal(absent.occurredInstant.toISOString(), NOW);
    const blank = parseReadingSessionBody({ bookId: "b", deltaMs: 1, occurredAt: "   " }, NOW);
    assert.equal(blank.occurredAt, NOW);
    const garbage = parseReadingSessionBody({ bookId: "b", deltaMs: 1, occurredAt: "yesterday" }, NOW);
    assert.equal(garbage.occurredAt, "yesterday");
    assert.equal(garbage.occurredInstant.toISOString(), NOW);
    const numeric = parseReadingSessionBody({ bookId: "b", deltaMs: 1, occurredAt: 1_790_000_000_000 }, NOW);
    assert.equal(numeric.occurredAt, NOW);
  });

  test("validation errors are the base ones with the base codes", () => {
    expectBookApiError(() => parseReadingSessionBody(null, NOW), 400, "invalid_json", "Request body must be a JSON object.");
    expectBookApiError(() => parseReadingSessionBody([], NOW), 400, "invalid_json", "Request body must be a JSON object.");
    expectBookApiError(() => parseReadingSessionBody({ deltaMs: 1 }, NOW), 400, "invalid_input", "bookId must be a string.");
    expectBookApiError(() => parseReadingSessionBody({ bookId: "  ", deltaMs: 1 }, NOW), 400, "invalid_input", "bookId is required.");
    expectBookApiError(
      () => parseReadingSessionBody({ bookId: "b".repeat(121), deltaMs: 1 }, NOW),
      400,
      "invalid_input",
      "bookId is too long.",
    );
    expectBookApiError(() => parseReadingSessionBody({ bookId: "b" }, NOW), 400, "invalid_input", "deltaMs must be a number.");
    expectBookApiError(
      () => parseReadingSessionBody({ bookId: "b", deltaMs: "60000" }, NOW),
      400,
      "invalid_input",
      "deltaMs must be a number.",
    );
    expectBookApiError(
      () => parseReadingSessionBody({ bookId: "b", deltaMs: 1.5 }, NOW),
      400,
      "invalid_input",
      "deltaMs must be an integer.",
    );
    expectBookApiError(
      () => parseReadingSessionBody({ bookId: "b", deltaMs: 0 }, NOW),
      400,
      "invalid_input",
      "deltaMs must be between 1 and 3600000.",
    );
    expectBookApiError(
      () => parseReadingSessionBody({ bookId: "b", deltaMs: 3_600_001 }, NOW),
      400,
      "invalid_input",
      "deltaMs must be between 1 and 3600000.",
    );
    // the bounds themselves are accepted
    assert.equal(parseReadingSessionBody({ bookId: "b".repeat(120), deltaMs: 3_600_000 }, NOW).deltaMs, 3_600_000);
  });

  test("bookId is checked before deltaMs, and timezone adds no error", () => {
    expectBookApiError(
      () => parseReadingSessionBody({ deltaMs: "x", timezone: "+05:00" }, NOW),
      400,
      "invalid_input",
      "bookId must be a string.",
    );
  });
});

// ── H. Window, minutes rule, cross-route agreement ───────────────────────────

describe("H. window and minutes helpers", () => {
  test("the window is exactly 30 unique consecutive dates ending at today, across month and DST edges", () => {
    assert.equal(READING_DAY_WINDOW_DAYS, 30);
    const keys = windowDayKeysEndingAt("2026-11-01");
    assert.equal(keys.length, 30);
    assert.equal(new Set(keys).size, 30);
    assert.equal(keys[0], "2026-10-03");
    assert.equal(keys[29], "2026-11-01");
    assert.deepEqual(windowBoundsEndingAt("2026-03-01"), { startDayKey: "2026-01-31", endDayKey: "2026-03-01" });
    // leap year
    assert.deepEqual(windowBoundsEndingAt("2028-03-01"), { startDayKey: "2028-02-01", endDayKey: "2028-03-01" });
  });

  test("the window refuses a malformed or impossible today", () => {
    assert.throws(() => windowDayKeysEndingAt("2026-9-27"), RangeError);
    assert.throws(() => windowDayKeysEndingAt("2026-02-30"), RangeError);
  });

  test("minutes rule: 0 only for no activity, any activity above 0 ms is at least 1, otherwise ceil", () => {
    assert.equal(minutesFromActiveMs(0), 0);
    assert.equal(minutesFromActiveMs(-5), 0);
    assert.equal(minutesFromActiveMs(Number.NaN), 0);
    assert.equal(minutesFromActiveMs(1), 1);
    assert.equal(minutesFromActiveMs(60_000), 1);
    assert.equal(minutesFromActiveMs(60_001), 2);
    assert.equal(minutesFromActiveMs(720_000), 12);
  });

  test("dashboard readingDayToday and todayReadingMinutes equal the last consistencyLast30 entry for the same zone and instant", () => {
    const rows = [
      // a legacy UTC row and a Toronto row
      { dayKey: "2026-09-25", totalActiveMs: 540_000 },
      { dayKey: "2026-09-26", totalActiveMs: 719_001 },
      // a future-dated row outside the window must not leak in
      { dayKey: "2026-09-27", totalActiveMs: 60_000 },
    ];
    for (const [instant, zone, expectedToday, expectedMinutes] of [
      ["2026-09-27T02:30:00.000Z", "America/Toronto", "2026-09-26", 12],
      ["2026-09-26T16:00:00.000Z", "Asia/Tokyo", "2026-09-27", 1],
      ["2026-09-26T10:00:00.000Z", "Pacific/Pago_Pago", "2026-09-25", 9],
    ] as const) {
      const readingDayToday = localDayKey(at(instant), zone);
      const todayReadingMinutes = readingMinutesOnDay(readingDayToday, rows);
      const history = dailyReadingMinutes(readingDayToday, rows);
      const last = history[history.length - 1]!;
      assert.equal(history.length, 30);
      assert.equal(readingDayToday, expectedToday);
      assert.equal(last.date, readingDayToday);
      assert.equal(todayReadingMinutes, expectedMinutes);
      assert.equal(last.minutesRead, todayReadingMinutes);
    }
  });

  test("dailyReadingMinutes sums rows that share a date and reports 0 only for dates with no activity", () => {
    const history = dailyReadingMinutes("2026-09-26", [
      { dayKey: "2026-09-26", totalActiveMs: 30_000 },
      { dayKey: "2026-09-26", totalActiveMs: 45_000 },
      { dayKey: "2026-08-28", totalActiveMs: 1 },
      { dayKey: "2026-08-27", totalActiveMs: 600_000 },
    ]);
    assert.equal(history[0]!.date, "2026-08-28");
    assert.equal(history[0]!.minutesRead, 1);
    assert.equal(history[29]!.minutesRead, 2);
    assert.equal(history.filter((d) => d.minutesRead === 0).length, 28);
    assert.equal(readingMinutesOnDay("2026-09-20", []), 0);
  });
});
