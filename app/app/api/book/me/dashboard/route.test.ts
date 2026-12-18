// W2-BE-READING-DAY (OD-29) — seam tests for GET /book/me/dashboard.
//
// The route runs for real through tests/_lib/route-harness.ts. Two
// repositories run for real against an in-memory DynamoDB:
//   - book-metrics-repo.ts `listReadingDays`, so the tests see the stored
//     READINGDAY# rows themselves (target J);
//   - streak-repo.ts `readStreakSnapshot`, the no-create stored-zone read
//     (invariant 3), and `listReadingDaysInRange`, which the streak route's
//     history reads (target H drives the real streak route on the same rows).
// The fake answers GetCommand and the two Query shapes those helpers send.
// Every other command (any Put, Update, Delete or TransactWrite) throws, and
// the create-on-read getOrCreateStreak is a spy that only reads a seeded row,
// so "the stored-zone lookup creates no row" is enforced by the fake.
//
// The clock is pinned (node:test Date mock) to 2026-09-27T02:30Z: 22:30 on the
// 26th in Toronto, 11:30 on the 27th in Tokyo, the 27th in UTC.
//
// Process-zone independence: the package lanes run this file under TZ=UTC and
// TZ=Pacific/Kiritimati; the expected dates below are the same under both.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { bookUserPk, readingDaySk, streakSk } from "@/app/app/api/book/_lib/keys";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const requireCjs = createRequire(import.meta.url);
const STREAK_REPO_PATH = fileURLToPath(new URL("../../_lib/streak-repo.ts", import.meta.url));
const BOOK_METRICS_REPO_PATH = fileURLToPath(new URL("../../_lib/book-metrics-repo.ts", import.meta.url));

const USER = "user-1";
const TABLE = "book-table-test";
const PINNED_NOW = "2026-09-27T02:30:00.000Z";
const MINUTE_MS = 60_000;

// ── In-memory DynamoDB ───────────────────────────────────────────────────────

type FakeItem = Record<string, unknown>;
type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

const table = new Map<string, FakeItem>();
const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
let failStreakRead = false;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}
function keyOf(pk: unknown, sk: unknown): string {
  return `${String(pk)}|${String(sk)}`;
}
function seed(item: FakeItem): void {
  table.set(keyOf(item.PK, item.SK), clone(item));
}
function snapshot(): string {
  return JSON.stringify([...table.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function queryItems(input: Record<string, unknown>): FakeItem[] {
  const values = input.ExpressionAttributeValues as Record<string, string>;
  const ofUser = [...table.values()].filter((item) => item.PK === values[":pk"]);
  let matching: FakeItem[];
  if (input.KeyConditionExpression === "PK = :pk AND begins_with(SK, :prefix)") {
    matching = ofUser.filter((item) => String(item.SK).startsWith(values[":prefix"]!));
  } else if (input.KeyConditionExpression === "PK = :pk AND SK BETWEEN :start AND :end") {
    matching = ofUser.filter((item) => String(item.SK) >= values[":start"]! && String(item.SK) <= values[":end"]!);
  } else {
    throw new Error(`fake DynamoDB: unsupported key condition ${String(input.KeyConditionExpression)}`);
  }
  return matching.sort((a, b) => (String(a.SK) < String(b.SK) ? -1 : 1));
}

const fakeDdb = {
  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    const input = command.input;
    sent.push({ name, input: clone(input) });
    if (name === "GetCommand") {
      const key = input.Key as { PK: string; SK: string };
      if (failStreakRead && key.SK === streakSk()) {
        throw Object.assign(new Error("ProvisionedThroughputExceededException"), {
          name: "ProvisionedThroughputExceededException",
        });
      }
      return { Item: clone(table.get(keyOf(key.PK, key.SK))) };
    }
    if (name === "QueryCommand") return { Items: clone(queryItems(input)) };
    throw new Error(`fake DynamoDB: ${name} is a write these GET routes must never make`);
  },
};

const streakReads = () =>
  sent.filter((c) => c.name === "GetCommand" && (c.input.Key as { SK: string }).SK === streakSk()).length;

// ── Stubs ────────────────────────────────────────────────────────────────────

const guards = guardStub({ sub: USER, email: "user@test" });

type BookMetricsRepo = typeof import("@/app/app/api/book/_lib/book-metrics-repo");
type StreakRepo = typeof import("@/app/app/api/book/_lib/streak-repo");
let realBookMetrics: BookMetricsRepo | null = null;
let realStreakRepo: StreakRepo | null = null;
const bookMetrics = (): BookMetricsRepo => (realBookMetrics ??= requireCjs(BOOK_METRICS_REPO_PATH) as BookMetricsRepo);
const streakRepo = (): StreakRepo => (realStreakRepo ??= requireCjs(STREAK_REPO_PATH) as StreakRepo);

let failReadingDays = false;
const listReadingDays = makeSpy(async (tableName: string, userId: string) => {
  if (failReadingDays) throw new Error("readingDays read failed");
  return bookMetrics().listReadingDays(tableName, userId);
});

/** `"fail"` makes the settings read reject; `null` is "no settings row". */
let settings: Record<string, unknown> | null | "fail" = { privacy: { saveReadingHistory: true } };
const getUserSettingsItem = makeSpy(async (_tableName: string, userId: string) => {
  if (settings === "fail") throw new Error("settings read failed");
  return settings === null ? null : { userId, settings, createdAt: "", updatedAt: "" };
});

let failEntitlement = false;
const getUserEntitlement = makeSpy(async () => {
  if (failEntitlement) throw new Error("entitlement read failed");
  return { plan: "FREE" };
});

// The streak route's create-on-read self-read: it returns a SEEDED row only
// and never creates one. The dashboard must never call it.
const getOrCreateStreak = makeSpy(async (tableName: string, userId: string) => {
  const row = await streakRepo().readStreakSnapshot(tableName, userId);
  if (!row) throw new Error("getOrCreateStreak would create a row: seed one for streak GETs");
  return row;
});
const updateStreakOnLoopComplete = makeSpy(async () => {
  throw new Error("updateStreakOnLoopComplete writes the streak row: never from a GET");
});

const stubs: Record<string, unknown> = {
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser: guards.requireActiveBookUser },
  "@/app/app/api/book/_lib/env": {
    getBookTableName: async () => TABLE,
    getBookContentBucket: async () => "content-bucket-test",
    getAppBaseUrl: async () => "http://localhost",
  },
  "./env": { getBookTableName: async () => TABLE, getAppBaseUrl: async () => "http://localhost" },
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDdb },
  "@/app/app/api/book/_lib/library-catalog": { listPublishedLibraryCatalog: async () => [] },
  "@/app/app/api/book/_lib/flow-points-repo": {
    getUserFlowPointsState: async () => ({ points: 140 }),
    awardFlowPoints: async () => {
      throw new Error("a GET never awards points");
    },
  },
  "@/app/app/api/book/_lib/repo": {
    getUserEntitlement,
    getUserProfileItem: async () => null,
    getUserSettingsItem,
    listAllUserBookStates: async () => [],
    listAllUserProgress: async () => [],
    listBadgeAwards: async () => [],
    listReadingDays,
    listSavedBooks: async () => [],
    listUserChapterStates: async () => [],
  },
};
// The real streak-repo (its no-create read and range read run against
// fakeDdb), with the create-on-read and the streak writer replaced by spies.
Object.defineProperty(stubs, "@/app/app/api/book/_lib/streak-repo", {
  enumerable: true,
  get: () => ({ ...streakRepo(), getOrCreateStreak, updateStreakOnLoopComplete }),
});

const harness = installRouteHarness(stubs);

let GET: (req: Request) => Promise<Response>;
let STREAK_GET: (req: Request) => Promise<Response>;
before(async () => {
  GET = (await import("./route")).GET;
  STREAK_GET = (await import("../streak/route")).GET;
});
after(() => harness.restore());

beforeEach(() => {
  table.clear();
  sent.length = 0;
  failStreakRead = false;
  failReadingDays = false;
  failEntitlement = false;
  settings = { privacy: { saveReadingHistory: true } };
  guards.reset();
  guards.setError(null);
  listReadingDays.calls.length = 0;
  getUserSettingsItem.calls.length = 0;
  getUserEntitlement.calls.length = 0;
  getOrCreateStreak.calls.length = 0;
  updateStreakOnLoopComplete.calls.length = 0;
});

// ── Helpers ──────────────────────────────────────────────────────────────────

type Clock = { mock: { timers: { enable: (options: { apis: Array<"Date">; now: number }) => void } } };

function pinClock(t: Clock, now: string = PINNED_NOW): void {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
}

function seedStreakZone(lastActiveTimezone: unknown): void {
  seed({
    PK: bookUserPk(USER),
    SK: streakSk(),
    currentStreak: 3,
    longestStreak: 9,
    lastActiveDate: "2026-09-26",
    lastActiveTimezone,
    streakShieldsHeld: 1,
    consistencyLast30: 12,
    milestonesReached: [3],
  });
}

/** A reading-day row; `timezone` only for a row a W2 writer filed. */
function seedReadingDay(dayKey: string, totalActiveMs: number, timezone?: string): void {
  seed({
    PK: bookUserPk(USER),
    SK: readingDaySk(dayKey),
    entity: "BOOK_USER_READING_DAY",
    userId: USER,
    dayKey,
    totalActiveMs,
    updatedAt: `${dayKey}T13:00:00.000Z`,
    lastActivityAt: `${dayKey}T13:00:00.000Z`,
    ...(timezone === undefined ? {} : { timezone }),
  });
}

function nativeGet(query = ""): Request {
  return new Request(`http://localhost/app/api/book/me/dashboard${query}`, {
    headers: { authorization: "Bearer x" },
  });
}

type DashboardBody = Record<string, unknown> & {
  readingDays: Array<Record<string, unknown>>;
  readingDayTimezone: string;
  readingDayToday: string;
  todayReadingMinutes: number | null;
  partial: boolean;
  warnings: string[];
};

async function dashboard(query = ""): Promise<DashboardBody> {
  const res = await GET(nativeGet(query));
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as DashboardBody;
}

type StreakBody = {
  consistencyLast30: Array<{ date: string; minutesRead: number }> | null;
  consistencyTimezone: string;
};

async function streak(query = ""): Promise<StreakBody> {
  const res = await STREAK_GET(
    new Request(`http://localhost/app/api/book/me/streak${query}`, { headers: { authorization: "Bearer x" } }),
  );
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as StreakBody;
}

const BASE_DASHBOARD_KEYS = [
  "catalog",
  "entitlement",
  "profile",
  "settings",
  "progress",
  "bookStates",
  "chapterStates",
  "saved",
  "readingDays",
  "badgeAwards",
  "insightPointsBalance",
  "partial",
  "warnings",
] as const;
const ADDED_DASHBOARD_KEYS = ["readingDayTimezone", "readingDayToday", "todayReadingMinutes"] as const;

// ── Seams ────────────────────────────────────────────────────────────────────

describe("seams", () => {
  test("the auth guard is invoked, and its BookApiError maps to the error envelope", async () => {
    guards.setError(new BookApiError(401, "unauthorized", "Sign in required."));
    const res = await GET(nativeGet("?timezone=America/Toronto"));
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    assert.equal(body.error.code, "unauthorized");
    assert.equal(typeof body.error.requestId, "string");
    assert.equal(guards.requireActiveBookUser.calls.length, 1);
    assert.equal(listReadingDays.calls.length, 0);
    assert.equal(sent.length, 0);
  });

  test("a failed critical read still fails loud with 503, whatever the zone", async () => {
    failEntitlement = true;
    const res = await GET(nativeGet("?timezone=America/Toronto"));
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: { code: string; details: { failedSources: string[] } } };
    assert.equal(body.error.code, "dashboard_unavailable");
    assert.deepEqual(body.error.details.failedSources, ["entitlement"]);
  });
});

// ── F. Today's reading minutes ───────────────────────────────────────────────

describe("F. dashboard today", () => {
  test("todayReadingMinutes is the readingDayToday row in the resolved zone", async (t) => {
    pinClock(t);
    seedReadingDay("2026-09-25", 9 * MINUTE_MS);
    seedReadingDay("2026-09-26", 12 * MINUTE_MS, "America/Toronto");
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);

    const toronto = await dashboard("?timezone=America%2FToronto");
    assert.equal(toronto.readingDayTimezone, "America/Toronto");
    assert.equal(toronto.readingDayToday, "2026-09-26", "22:30 on the 26th in Toronto");
    assert.equal(toronto.todayReadingMinutes, 12);
    assert.equal(toronto.partial, false);
    assert.deepEqual(toronto.warnings, []);

    const tokyo = await dashboard("?timezone=Asia/Tokyo");
    assert.equal(tokyo.readingDayTimezone, "Asia/Tokyo");
    assert.equal(tokyo.readingDayToday, "2026-09-27");
    assert.equal(tokyo.todayReadingMinutes, 4);

    // A half-hour zone buckets by its own date (its reported name is not
    // asserted: it differs across ICU builds).
    const kolkata = await dashboard("?timezone=Asia/Kolkata");
    assert.equal(kolkata.readingDayToday, "2026-09-27", "08:00 on the 27th in Kolkata");
    assert.equal(kolkata.todayReadingMinutes, 4);

    // A valid query zone needs no stored-zone read.
    assert.equal(streakReads(), 0);
    assert.equal(getOrCreateStreak.calls.length, 0);
  });

  test("the minutes rule: no row is 0 while history is on, and any activity is at least 1", async (t) => {
    pinClock(t);
    const none = await dashboard("?timezone=America/Toronto");
    assert.equal(none.todayReadingMinutes, 0, "history on and no row: a vouched 0");

    seedReadingDay("2026-09-26", 1);
    assert.equal((await dashboard("?timezone=America/Toronto")).todayReadingMinutes, 1);
    seedReadingDay("2026-09-26", 60_001);
    assert.equal((await dashboard("?timezone=America/Toronto")).todayReadingMinutes, 2);

    // No settings row at all: the writer records by default, so 0 is vouched.
    settings = null;
    table.clear();
    assert.equal((await dashboard("?timezone=America/Toronto")).todayReadingMinutes, 0);
  });

  test("absent timezone uses the stored lastActiveTimezone, then UTC", async (t) => {
    pinClock(t);
    seedStreakZone("Asia/Tokyo");
    seedReadingDay("2026-09-26", 12 * MINUTE_MS);
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);

    const stored = await dashboard();
    assert.equal(stored.readingDayTimezone, "Asia/Tokyo");
    assert.equal(stored.readingDayToday, "2026-09-27");
    assert.equal(stored.todayReadingMinutes, 4);
    assert.equal(streakReads(), 1, "one no-create snapshot read");

    // A valid query zone wins over the stored zone.
    const query = await dashboard("?timezone=America/Toronto");
    assert.equal(query.readingDayTimezone, "America/Toronto");
    assert.equal(query.todayReadingMinutes, 12);

    // An invalid query zone is absent: the stored zone decides.
    for (const q of ["?timezone=%2B05%3A00", "?timezone=Mars%2FBase", `?timezone=${"x".repeat(65)}`, "?timezone="]) {
      const body = await dashboard(q);
      assert.equal(body.readingDayTimezone, "Asia/Tokyo", q);
      assert.equal(body.readingDayToday, "2026-09-27", q);
    }

    // An invalid stored zone is absent too, and so is no streak row: UTC.
    seedStreakZone("garbage zone");
    const invalidStored = await dashboard("?timezone=-0400");
    assert.equal(invalidStored.readingDayTimezone, "UTC");
    assert.equal(invalidStored.readingDayToday, "2026-09-27");
    assert.equal(invalidStored.partial, false, "an invalid stored zone is not a failed lookup");

    table.delete(keyOf(bookUserPk(USER), streakSk()));
    const none = await dashboard();
    assert.equal(none.readingDayTimezone, "UTC");
    assert.equal(none.readingDayToday, "2026-09-27");
    assert.equal(none.todayReadingMinutes, 4);
  });

  test("the reported zone is the canonical name", async (t) => {
    pinClock(t);
    const body = await dashboard("?timezone=america/toronto");
    assert.equal(body.readingDayTimezone, "America/Toronto");
    assert.equal(body.readingDayToday, "2026-09-26");
  });

  test("the stored-zone lookup creates no row", async (t) => {
    pinClock(t);
    // No streak row exists: a create-on-read would Put one (the fake throws on
    // any write), and getOrCreateStreak is never called.
    const body = await dashboard();
    assert.equal(body.readingDayTimezone, "UTC");
    assert.equal(getOrCreateStreak.calls.length, 0);
    assert.equal(updateStreakOnLoopComplete.calls.length, 0);
    assert.ok(sent.every((c) => c.name === "GetCommand" || c.name === "QueryCommand"), "reads only");
    assert.equal(table.size, 0, "nothing was created");
  });

  test("todayReadingMinutes is null when saveReadingHistory is false or the readingDays read failed", async (t) => {
    pinClock(t);
    seedReadingDay("2026-09-26", 12 * MINUTE_MS);

    settings = { privacy: { saveReadingHistory: false } };
    const off = await dashboard("?timezone=America/Toronto");
    assert.equal(off.todayReadingMinutes, null, "history off: unknown, never 0");
    assert.deepEqual(off.readingDays, [], "base: history off returns no rows");
    assert.equal(off.readingDayTimezone, "America/Toronto");
    assert.equal(off.readingDayToday, "2026-09-26");
    assert.equal(off.partial, false);

    settings = { privacy: { saveReadingHistory: true } };
    failReadingDays = true;
    const failed = await dashboard("?timezone=America/Toronto");
    assert.equal(failed.todayReadingMinutes, null, "readingDays read failed: unknown, never 0");
    assert.equal(failed.readingDayToday, "2026-09-26");
    assert.equal(failed.partial, true);
    assert.deepEqual(failed.warnings, ["readingDays"]);
  });

  test("todayReadingMinutes is null when the settings read failed (unknown history setting is not a 0)", async (t) => {
    pinClock(t);
    settings = "fail";
    // No row today: with the history setting unknown, a 0 could not be vouched for.
    const empty = await dashboard("?timezone=America/Toronto");
    assert.equal(empty.todayReadingMinutes, null);
    assert.equal(empty.partial, true);
    assert.deepEqual(empty.warnings, ["settings"]);
    // The base keys keep their base meaning: settings null, readingDays the
    // rows (the base defaults saveReadingHistory to true when the read fails).
    assert.equal(empty.settings, null);

    seedReadingDay("2026-09-26", 12 * MINUTE_MS);
    const withRow = await dashboard("?timezone=America/Toronto");
    assert.equal(withRow.todayReadingMinutes, null);
    assert.deepEqual(withRow.readingDays.map((row) => row.dayKey), ["2026-09-26"]);
  });

  test("a failed stored-zone lookup marks the dashboard partial and reports UTC", async (t) => {
    pinClock(t);
    seedStreakZone("America/Toronto");
    seedReadingDay("2026-09-26", 12 * MINUTE_MS);
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);
    failStreakRead = true;

    const body = await dashboard();
    assert.equal(body.readingDayTimezone, "UTC", "the zone the dates were computed in");
    assert.equal(body.readingDayToday, "2026-09-27");
    assert.equal(body.todayReadingMinutes, 4, "the UTC date's row, labelled UTC");
    assert.equal(body.partial, true);
    assert.deepEqual(body.warnings, ["storedTimezone"]);
    assert.equal(streakReads(), 1);

    // With a valid query zone the lookup is not made, so nothing is partial.
    sent.length = 0;
    const query = await dashboard("?timezone=America/Toronto");
    assert.equal(query.readingDayTimezone, "America/Toronto");
    assert.equal(query.partial, false);
    assert.deepEqual(query.warnings, []);
    assert.equal(streakReads(), 0);
  });
});

// ── H. Cross-route agreement ─────────────────────────────────────────────────

describe("H. dashboard and streak agree", () => {
  test("dashboard readingDayToday and todayReadingMinutes equal the last consistencyLast30 entry for the same zone and instant", async (t) => {
    // Both REAL routes, the same seeded rows, the same pinned instant. (The
    // streak route reads its own row; the query zone wins over its "UTC".)
    seedStreakZone("UTC");
    seedReadingDay("2026-09-25", 9 * MINUTE_MS);
    seedReadingDay("2026-09-26", 12 * MINUTE_MS + 1, "America/Toronto");
    seedReadingDay("2026-09-27", 30_000);
    seedReadingDay("2026-09-28", 5 * MINUTE_MS, "Pacific/Kiritimati");
    const instants = [PINNED_NOW, "2026-09-26T10:30:00.000Z", "2026-09-27T23:59:59.999Z", "2026-11-01T05:30:00.000Z"];
    const zones = ["America/Toronto", "Asia/Tokyo", "Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC", "Asia/Kolkata"];
    let compared = 0;
    for (const instant of instants) {
      for (const zone of zones) {
        t.mock.timers.reset();
        pinClock(t, instant);
        const query = `?timezone=${encodeURIComponent(zone)}`;
        const dash = await dashboard(query);
        const history = await streak(query);
        assert.equal(dash.readingDayTimezone, history.consistencyTimezone, `${zone} @ ${instant}`);
        assert.ok(Array.isArray(history.consistencyLast30));
        const last = history.consistencyLast30.at(-1)!;
        assert.equal(dash.readingDayToday, last.date, `${zone} @ ${instant}`);
        assert.equal(dash.todayReadingMinutes, last.minutesRead, `${zone} @ ${instant}`);
        compared += 1;
      }
    }
    assert.equal(compared, instants.length * zones.length);

    // The stored zone (no query on either route) agrees too.
    t.mock.timers.reset();
    pinClock(t);
    seedStreakZone("America/Toronto");
    const dash = await dashboard();
    const history = await streak();
    assert.equal(dash.readingDayTimezone, "America/Toronto");
    assert.equal(history.consistencyTimezone, "America/Toronto");
    assert.equal(dash.readingDayToday, history.consistencyLast30!.at(-1)!.date);
    assert.equal(dash.todayReadingMinutes, history.consistencyLast30!.at(-1)!.minutesRead);
    assert.equal(dash.todayReadingMinutes, 13, "12 min + 1 ms reports 13 on both routes");
  });

  test("with history off both routes report unknown, in the same zone and date", async (t) => {
    pinClock(t);
    settings = { privacy: { saveReadingHistory: false } };
    seedStreakZone("Asia/Tokyo");
    const dash = await dashboard("?timezone=America/Toronto");
    const history = await streak("?timezone=America/Toronto");
    assert.equal(dash.todayReadingMinutes, null);
    assert.equal(history.consistencyLast30, null);
    assert.equal(dash.readingDayTimezone, history.consistencyTimezone);
  });
});

// ── J. Legacy rows untouched ─────────────────────────────────────────────────

describe("J. reading-day rows (dashboard GET)", () => {
  test("pre-existing UTC rows are byte-identical after a dashboard GET, and are returned without timezone", async (t) => {
    pinClock(t);
    seedStreakZone("America/Toronto");
    seedReadingDay("2026-09-24", 540_000);
    seedReadingDay("2026-09-25", 61_000);
    seedReadingDay("2026-09-26", 720_000, "America/Toronto");
    const before = snapshot();

    const body = await dashboard();
    assert.equal(snapshot(), before, "no row is rewritten, re-keyed or backfilled");
    assert.ok(sent.every((c) => c.name === "GetCommand" || c.name === "QueryCommand"), "the GET writes nothing");

    assert.deepEqual(body.readingDays, [
      { userId: USER, dayKey: "2026-09-24", totalActiveMs: 540_000, updatedAt: "2026-09-24T13:00:00.000Z", lastActivityAt: "2026-09-24T13:00:00.000Z" },
      { userId: USER, dayKey: "2026-09-25", totalActiveMs: 61_000, updatedAt: "2026-09-25T13:00:00.000Z", lastActivityAt: "2026-09-25T13:00:00.000Z" },
      { userId: USER, dayKey: "2026-09-26", totalActiveMs: 720_000, updatedAt: "2026-09-26T13:00:00.000Z", lastActivityAt: "2026-09-26T13:00:00.000Z", timezone: "America/Toronto" },
    ]);
    assert.equal("timezone" in body.readingDays[0]!, false);
    assert.equal("timezone" in body.readingDays[1]!, false);
    assert.equal(body.todayReadingMinutes, 12);
  });
});

// ── K. Web unchanged ─────────────────────────────────────────────────────────

describe("K. web client", () => {
  test("a dashboard GET with no query keeps every base key", async (t) => {
    pinClock(t);
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);
    // The web fetch: a cookie session, no query.
    const res = await GET(
      new Request("http://localhost/app/api/book/me/dashboard", { headers: { cookie: "id_token=x" } }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as DashboardBody;
    assert.equal(guards.requireActiveBookUser.calls.length, 1);
    assert.deepEqual(Object.keys(body).sort(), [...BASE_DASHBOARD_KEYS, ...ADDED_DASHBOARD_KEYS].sort());
    // Every base key keeps its name, type and meaning.
    assert.deepEqual(body.catalog, []);
    assert.deepEqual(body.entitlement, { plan: "FREE" });
    assert.equal(body.profile, null);
    assert.deepEqual(body.settings, { privacy: { saveReadingHistory: true } });
    assert.deepEqual(body.progress, []);
    assert.deepEqual(body.bookStates, []);
    assert.deepEqual(body.chapterStates, []);
    assert.deepEqual(body.saved, []);
    assert.deepEqual(body.readingDays, [
      { userId: USER, dayKey: "2026-09-27", totalActiveMs: 240_000, updatedAt: "2026-09-27T13:00:00.000Z", lastActivityAt: "2026-09-27T13:00:00.000Z" },
    ]);
    assert.deepEqual(body.badgeAwards, []);
    assert.equal(body.insightPointsBalance, 140);
    assert.equal(body.partial, false);
    assert.deepEqual(body.warnings, []);
    // The additive fields, under the fallback zone (no stored zone).
    assert.equal(body.readingDayTimezone, "UTC");
    assert.equal(body.readingDayToday, "2026-09-27");
    assert.equal(body.todayReadingMinutes, 4);
  });
});
