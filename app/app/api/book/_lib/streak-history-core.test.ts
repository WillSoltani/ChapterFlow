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
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSISTENCY_TIMEZONE,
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
  const recorded = buildStreakHistory("2026-09-26", [], { saveReadingHistory: true });
  assert.notEqual(typeof recorded.consistencyLast30, "number");
  assert.ok(Array.isArray(recorded.consistencyLast30));
  const off = buildStreakHistory("2026-09-26", [], { saveReadingHistory: false });
  assert.equal(off.consistencyLast30, null);
});

test("consistencyTimezone names the zone the window was computed in", () => {
  assert.equal(CONSISTENCY_TIMEZONE, "UTC");
  const history = buildStreakHistory("2026-09-26", [], { saveReadingHistory: true });
  assert.equal(history.consistencyTimezone, CONSISTENCY_TIMEZONE);
  assert.deepEqual(Object.keys(history).sort(), ["consistencyLast30", "consistencyTimezone"]);
  // Present even when the history is null: the zone is still the one the server uses.
  assert.equal(
    buildStreakHistory("2026-09-26", [], { saveReadingHistory: false }).consistencyTimezone,
    CONSISTENCY_TIMEZONE,
  );
});

test("consistencyTodayDayKey is the UTC calendar date, not the process-local one", () => {
  // 23:30 UTC on the 26th is already the 27th in UTC+1 and still the 26th in UTC.
  assert.equal(consistencyTodayDayKey(new Date("2026-09-26T23:30:00.000Z")), "2026-09-26");
  assert.equal(consistencyTodayDayKey(new Date("2026-09-27T00:00:00.000Z")), "2026-09-27");
  assert.equal(consistencyTodayDayKey(new Date("2026-01-01T00:00:00.000-05:00")), "2026-01-01");
  assert.equal(consistencyTodayDayKey(new Date("2025-12-31T23:59:59.999-00:00")), "2025-12-31");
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
