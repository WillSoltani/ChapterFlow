/**
 * W1-BE-PROFILE-PREFS stage 2 — the 30-day reading history behind
 * `GET /book/me/streak` (`consistencyLast30` + `consistencyTimezone`).
 *
 * Red-team target I (brief `W1-BE-PROFILE-PREFS.md`), invariants 7-10:
 *   - exactly 30 unique, consecutive, oldest-first dates ending at today (UTC)
 *   - minutesRead is 0 only when no READINGDAY activity exists for the date;
 *     any activity above 0 ms reports at least 1 minute
 *   - null when the server did not record reading days (saveReadingHistory off)
 *   - never the stored numeric count that shares the name (streak-repo.ts)
 *   - consistencyTimezone is the zone the window's dates were computed in
 *
 * W2-BE-READING-DAY stage 2 (OD-29, red-team G and H, invariants 14-15): the
 * window ends at today in the RESOLVED zone (no longer the constant "UTC"),
 * consistencyTimezone names that zone, and the window and minutes rule are
 * reading-day-core's, so the heatmap and the dashboard's today agree.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as streakHistoryCore from "./streak-history-core";
import {
  dailyReadingMinutes,
  localDayKey,
  readingMinutesOnDay,
  resolveReadingDayZone,
} from "./reading-day-core";
import {
  CONSISTENCY_WINDOW_DAYS,
  buildConsistencyLast30,
  buildStreakHistory,
  consistencyTodayDayKey,
  consistencyWindowBounds,
  consistencyWindowDayKeys,
  isReadingHistoryRecorded,
} from "./streak-history-core";

const MINUTE_MS = 60_000;

function nextUtcDay(dayKey: string): string {
  const [y, m, d] = dayKey.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

test("consistencyLast30 has 30 unique oldest-first UTC dates ending today", () => {
  const today = "2026-09-26";
  const history = buildConsistencyLast30(today, [], { saveReadingHistory: true });
  assert.ok(Array.isArray(history), "history must be an array when reading days are recorded");
  assert.equal(history.length, 30);
  assert.equal(CONSISTENCY_WINDOW_DAYS, 30);
  assert.equal(history[0]?.date, "2026-08-28");
  assert.equal(history[29]?.date, today);
  assert.equal(new Set(history.map((day) => day.date)).size, 30, "dates must be unique");
  for (let i = 1; i < history.length; i += 1) {
    assert.equal(
      history[i]?.date,
      nextUtcDay(history[i - 1]!.date),
      `entry ${i} must be the day after entry ${i - 1}`,
    );
  }
  for (const day of history) {
    assert.deepEqual(Object.keys(day).sort(), ["date", "minutesRead"]);
    assert.equal(day.minutesRead, 0, "no READINGDAY record means 0 minutes");
  }
});

test("the window crosses month, year and leap-day boundaries in UTC", () => {
  const leap = consistencyWindowDayKeys("2028-03-01");
  assert.equal(leap.length, 30);
  assert.ok(leap.includes("2028-02-29"), "a leap day inside the window is kept");
  assert.equal(leap[29], "2028-03-01");
  assert.equal(leap[0], "2028-02-01");

  const newYear = consistencyWindowDayKeys("2027-01-05");
  assert.equal(newYear[0], "2026-12-07");
  assert.equal(newYear[29], "2027-01-05");
  assert.equal(new Set(newYear).size, 30);
});

test("the window bounds are the first and last of the 30 day keys", () => {
  assert.deepEqual(consistencyWindowBounds("2026-09-26"), {
    startDayKey: "2026-08-28",
    endDayKey: "2026-09-26",
  });
  const keys = consistencyWindowDayKeys("2026-03-01");
  assert.deepEqual(consistencyWindowBounds("2026-03-01"), {
    startDayKey: keys[0],
    endDayKey: keys[29],
  });
});

test("minutesRead reports recorded activity per date and ignores rows outside the window", () => {
  const history = buildConsistencyLast30(
    "2026-09-26",
    [
      { dayKey: "2026-09-26", totalActiveMs: 12 * MINUTE_MS },
      { dayKey: "2026-09-20", totalActiveMs: 90 * MINUTE_MS + 1 },
      { dayKey: "2026-08-28", totalActiveMs: 5 * MINUTE_MS },
      // outside the window on both sides: never reported
      { dayKey: "2026-08-27", totalActiveMs: 40 * MINUTE_MS },
      { dayKey: "2026-09-27", totalActiveMs: 40 * MINUTE_MS },
    ],
    { saveReadingHistory: true },
  );
  assert.ok(history);
  const byDate = new Map(history.map((day) => [day.date, day.minutesRead]));
  assert.equal(byDate.get("2026-09-26"), 12);
  assert.equal(byDate.get("2026-09-20"), 91, "partial minutes round up");
  assert.equal(byDate.get("2026-08-28"), 5);
  assert.equal(byDate.has("2026-08-27"), false);
  assert.equal(byDate.has("2026-09-27"), false);
  const nonZero = history.filter((day) => day.minutesRead > 0).map((day) => day.date);
  assert.deepEqual(nonZero, ["2026-08-28", "2026-09-20", "2026-09-26"]);
});

test("sub-minute activity reports 1 minute", () => {
  const history = buildConsistencyLast30(
    "2026-09-26",
    [
      { dayKey: "2026-09-25", totalActiveMs: 1 },
      { dayKey: "2026-09-24", totalActiveMs: 59_999 },
      { dayKey: "2026-09-23", totalActiveMs: 60_000 },
      { dayKey: "2026-09-22", totalActiveMs: 0 },
    ],
    { saveReadingHistory: true },
  );
  assert.ok(history);
  const byDate = new Map(history.map((day) => [day.date, day.minutesRead]));
  assert.equal(byDate.get("2026-09-25"), 1, "1 ms of reading is never shown as no reading");
  assert.equal(byDate.get("2026-09-24"), 1);
  assert.equal(byDate.get("2026-09-23"), 1);
  assert.equal(byDate.get("2026-09-22"), 0, "a row with no activity is 0");
});

test("duplicate rows for one date add up instead of the last one winning", () => {
  const history = buildConsistencyLast30(
    "2026-09-26",
    [
      { dayKey: "2026-09-26", totalActiveMs: 30_000 },
      { dayKey: "2026-09-26", totalActiveMs: 90_000 },
    ],
    { saveReadingHistory: true },
  );
  assert.equal(history?.[29]?.minutesRead, 2);
});

test("non-finite or negative activity is not reading", () => {
  const history = buildConsistencyLast30(
    "2026-09-26",
    [
      { dayKey: "2026-09-26", totalActiveMs: Number.NaN },
      { dayKey: "2026-09-25", totalActiveMs: -5 },
      { dayKey: "2026-09-24", totalActiveMs: Number.POSITIVE_INFINITY },
    ],
    { saveReadingHistory: true },
  );
  assert.ok(history);
  assert.ok(history.every((day) => day.minutesRead === 0));
});

test("saveReadingHistory false yields null", () => {
  assert.equal(
    buildConsistencyLast30(
      "2026-09-26",
      [{ dayKey: "2026-09-26", totalActiveMs: 12 * MINUTE_MS }],
      { saveReadingHistory: false },
    ),
    null,
  );
  // Absent means recorded: the reading-session writer defaults to recording.
  assert.ok(Array.isArray(buildConsistencyLast30("2026-09-26", [], { saveReadingHistory: undefined })));
});

test("isReadingHistoryRecorded mirrors the reading-session writer's rule", () => {
  // reading-sessions/route.ts: `privacy?.saveReadingHistory ?? true`, then `if (saveReadingHistory)`.
  assert.equal(isReadingHistoryRecorded(undefined), true);
  assert.equal(isReadingHistoryRecorded(null), true);
  assert.equal(isReadingHistoryRecorded({}), true);
  assert.equal(isReadingHistoryRecorded({ privacy: null }), true);
  assert.equal(isReadingHistoryRecorded({ privacy: "on" }), true);
  assert.equal(isReadingHistoryRecorded({ privacy: {} }), true);
  assert.equal(isReadingHistoryRecorded({ privacy: { saveReadingHistory: true } }), true);
  assert.equal(isReadingHistoryRecorded({ privacy: { saveReadingHistory: null } }), true);
  assert.equal(isReadingHistoryRecorded({ privacy: { saveReadingHistory: false } }), false);
  // A malformed falsy value also stops the writer, so the server cannot vouch for zeros.
  assert.equal(isReadingHistoryRecorded({ privacy: { saveReadingHistory: 0 } }), false);
  assert.equal(isReadingHistoryRecorded({ privacy: { saveReadingHistory: "" } }), false);
});

test("consistencyLast30 is never the stored numeric count", () => {
  // streak-repo.ts parses the stored row's numeric `consistencyLast30`; the
  // response key of the same name must be the day array (or null).
  const recorded = buildStreakHistory("2026-09-26", [], { saveReadingHistory: true, timezone: "UTC" });
  assert.notEqual(typeof recorded.consistencyLast30, "number");
  assert.ok(Array.isArray(recorded.consistencyLast30));
  const off = buildStreakHistory("2026-09-26", [], { saveReadingHistory: false, timezone: "UTC" });
  assert.equal(off.consistencyLast30, null);
});

test("consistencyTimezone names the zone the window was computed in", () => {
  // W2-BE-READING-DAY retired the UTC constant: the zone is the resolved one
  // the caller computed today in, and the response shape is unchanged.
  assert.equal(
    (streakHistoryCore as Record<string, unknown>).CONSISTENCY_TIMEZONE,
    undefined,
    "no constant zone is left to report instead of the resolved one",
  );
  for (const timezone of ["UTC", "America/Toronto", "Asia/Tokyo", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    const history = buildStreakHistory("2026-09-26", [], { saveReadingHistory: true, timezone });
    assert.equal(history.consistencyTimezone, timezone);
    assert.deepEqual(Object.keys(history).sort(), ["consistencyLast30", "consistencyTimezone"]);
    // Present even when the history is null: the zone is still the one the server uses.
    const off = buildStreakHistory("2026-09-26", [], { saveReadingHistory: false, timezone });
    assert.equal(off.consistencyLast30, null);
    assert.equal(off.consistencyTimezone, timezone);
    assert.deepEqual(Object.keys(off).sort(), ["consistencyLast30", "consistencyTimezone"]);
  }
});

test("consistencyTodayDayKey in UTC is the UTC calendar date, not the process-local one", () => {
  // 23:30 UTC on the 26th is already the 27th in UTC+1 and still the 26th in UTC.
  assert.equal(consistencyTodayDayKey(new Date("2026-09-26T23:30:00.000Z"), "UTC"), "2026-09-26");
  assert.equal(consistencyTodayDayKey(new Date("2026-09-27T00:00:00.000Z"), "UTC"), "2026-09-27");
  assert.equal(consistencyTodayDayKey(new Date("2026-01-01T00:00:00.000-05:00"), "UTC"), "2026-01-01");
  assert.equal(consistencyTodayDayKey(new Date("2025-12-31T23:59:59.999-00:00"), "UTC"), "2025-12-31");
});

// ── G. The window ends at today in the resolved zone (W2-BE-READING-DAY) ─────

test("consistencyLast30 ends at today in the resolved zone and consistencyTimezone names it", () => {
  const rows = [
    { dayKey: "2026-09-25", totalActiveMs: 9 * MINUTE_MS },
    { dayKey: "2026-09-26", totalActiveMs: 12 * MINUTE_MS },
    { dayKey: "2026-09-27", totalActiveMs: 4 * MINUTE_MS },
  ];
  for (const [instant, zone, expectedToday, expectedTodayMinutes] of [
    // 22:30 in Toronto on the 26th is already the 27th in UTC.
    ["2026-09-27T02:30:00.000Z", "America/Toronto", "2026-09-26", 12],
    ["2026-09-27T02:30:00.000Z", "UTC", "2026-09-27", 4],
    // 01:00 in Tokyo on the 27th is still the 26th in UTC.
    ["2026-09-26T16:00:00.000Z", "Asia/Tokyo", "2026-09-27", 4],
    ["2026-09-26T16:00:00.000Z", "UTC", "2026-09-26", 12],
    // The extremes: UTC+14 and UTC-11 at one instant are two dates apart.
    ["2026-09-26T11:00:00.000Z", "Pacific/Kiritimati", "2026-09-27", 4],
    ["2026-09-26T11:00:00.000Z", "Pacific/Pago_Pago", "2026-09-26", 12],
    ["2026-09-26T10:00:00.000Z", "Pacific/Pago_Pago", "2026-09-25", 9],
  ] as const) {
    const today = consistencyTodayDayKey(new Date(instant), zone);
    assert.equal(today, expectedToday, `${instant} in ${zone}`);
    const history = buildStreakHistory(today, rows, { saveReadingHistory: true, timezone: zone });
    assert.equal(history.consistencyTimezone, zone, `${zone} is reported`);
    const days = history.consistencyLast30;
    assert.ok(Array.isArray(days));
    assert.equal(days.length, 30);
    assert.equal(new Set(days.map((day) => day.date)).size, 30);
    assert.equal(days[29]!.date, expectedToday, `the window ends at today in ${zone}`);
    assert.equal(days[0]!.date, consistencyWindowDayKeys(expectedToday)[0]);
    assert.equal(days[29]!.minutesRead, expectedTodayMinutes);
    assert.ok(
      days.every((day) => day.date <= expectedToday),
      "no date after today in the resolved zone is in the window",
    );
  }
});

test("a half-hour zone moves the window end on the half hour (Asia/Kolkata, date only)", () => {
  // UTC+05:30: 18:29Z is 23:59 on the 26th, 18:30Z is 00:00 on the 27th. The
  // reported name is the one Intl resolves (an alias on some ICU builds), so
  // only the dates are asserted here.
  const zone = resolveReadingDayZone("Asia/Kolkata", null).timezone;
  assert.equal(consistencyTodayDayKey(new Date("2026-09-26T18:29:00.000Z"), zone), "2026-09-26");
  assert.equal(consistencyTodayDayKey(new Date("2026-09-26T18:30:00.000Z"), zone), "2026-09-27");
});

test("the window and minutes come from reading-day-core, so the dashboard's today agrees with the last entry", () => {
  const rows = [
    { dayKey: "2026-09-26", totalActiveMs: 719_001 },
    { dayKey: "2026-09-26", totalActiveMs: 1 },
    { dayKey: "2026-09-20", totalActiveMs: 30_000 },
    { dayKey: "2026-08-27", totalActiveMs: 600_000 },
    { dayKey: "2026-09-27", totalActiveMs: 60_000 },
  ];
  for (const [instant, zone] of [
    ["2026-09-27T02:30:00.000Z", "America/Toronto"],
    ["2026-09-26T16:00:00.000Z", "Asia/Tokyo"],
    ["2026-09-26T10:00:00.000Z", "Pacific/Pago_Pago"],
  ] as const) {
    const now = new Date(instant);
    const today = consistencyTodayDayKey(now, zone);
    // What the dashboard computes for the same zone and instant.
    const readingDayToday = localDayKey(now, zone);
    const todayReadingMinutes = readingMinutesOnDay(readingDayToday, rows);
    const history = buildStreakHistory(today, rows, { saveReadingHistory: true, timezone: zone });
    assert.ok(history.consistencyLast30);
    assert.deepEqual(history.consistencyLast30, dailyReadingMinutes(today, rows));
    const last = history.consistencyLast30[history.consistencyLast30.length - 1]!;
    assert.equal(last.date, readingDayToday);
    assert.equal(last.minutesRead, todayReadingMinutes);
  }
});

test("an unresolved zone is refused, never reported as the zone the dates are in", () => {
  for (const bad of ["+05:00", "UTC+2", "Not/AZone", "", "x".repeat(65)]) {
    assert.throws(
      () => buildStreakHistory("2026-09-26", [], { saveReadingHistory: true, timezone: bad }),
      RangeError,
      `"${bad}" must be refused`,
    );
    assert.throws(() => consistencyTodayDayKey(new Date("2026-09-26T12:00:00.000Z"), bad), RangeError);
  }
});

test("a malformed today key is refused, never turned into a shifted window", () => {
  for (const bad of ["", "2026-9-26", "2026-02-30", "2026-13-01", "not-a-date", "2026-09-26T00:00:00Z"]) {
    assert.throws(
      () => buildConsistencyLast30(bad, [], { saveReadingHistory: true }),
      /today/,
      `"${bad}" must be refused`,
    );
  }
});
