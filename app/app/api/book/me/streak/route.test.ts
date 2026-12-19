import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
// keys.ts is pure (no server-only / AWS imports): imported REAL so the expected
// keys are built by the same helpers streak-repo.ts uses.
import { bookUserPk, readingDaySk, streakSk } from "@/app/app/api/book/_lib/keys";

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = Module._load;

function makeSpy<TArgs extends unknown[], TResult>(
  impl: (...args: TArgs) => TResult,
) {
  const spy = ((...args: TArgs) => {
    spy.calls.push(args);
    return impl(...args);
  }) as ((...args: TArgs) => TResult) & { calls: TArgs[] };
  spy.calls = [];
  return spy;
}

const purchaseStreakShield = makeSpy(async () => ({
  purchased: true as const,
  shieldsHeld: 2,
  balance: 125,
}));

let accountGuardError: BookApiError | null = null;
let accountGuardCalls = 0;

// ── GET seams (W1-BE-PROFILE-PREFS stage 2, target I) ───────────────────────
//
// The route's self-read stays `getOrCreateStreak` (a spy returning the stored
// row). The reading-day history runs the REAL streak-repo read helper against
// an in-memory DynamoDB that only answers reads: any write command throws, so
// "the history read writes nothing" is enforced by the fake, not asserted after
// the fact.

type StoredStreakRow = {
  userId: string;
  currentStreak: number;
  longestStreak: number;
  lastActiveDate: string | null;
  lastActiveTimezone: string | null;
  streakShieldsHeld: number;
  shieldUsedDates: string[];
  consistencyLast30: number;
  consistencyAbove80Since: string | null;
  milestonesReached: number[];
  createdAt: string;
  updatedAt: string;
};

function storedStreakRow(overrides: Partial<StoredStreakRow> = {}): StoredStreakRow {
  return {
    userId: "user-1",
    currentStreak: 3,
    longestStreak: 9,
    lastActiveDate: "2026-09-26",
    lastActiveTimezone: "UTC",
    streakShieldsHeld: 1,
    shieldUsedDates: [],
    // The STORED numeric count that shares the response key's name.
    consistencyLast30: 12,
    consistencyAbove80Since: null,
    milestonesReached: [3],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-09-26T00:00:00.000Z",
    ...overrides,
  };
}

let streakRow = storedStreakRow();
const getOrCreateStreak = makeSpy(async (_tableName: string, _userId: string) => streakRow);

let storedSettings: Record<string, unknown> | null = null;
const getUserSettingsItem = makeSpy(async (_tableName: string, userId: string) =>
  storedSettings === null
    ? null
    : { userId, settings: storedSettings, createdAt: "", updatedAt: "" },
);

type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };
type FakeItem = Record<string, unknown>;

const table = new Map<string, FakeItem>();
const sentCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
let queryPageSize = 1000;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function seed(item: FakeItem): void {
  table.set(`${String(item.PK)}|${String(item.SK)}`, clone(item));
}

const fakeDdb = {
  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    sentCommands.push({ name, input: clone(command.input) });
    if (name === "GetCommand") {
      const key = command.input.Key as { PK: string; SK: string };
      return { Item: clone(table.get(`${key.PK}|${key.SK}`)) };
    }
    if (name === "QueryCommand") {
      const expression = command.input.KeyConditionExpression;
      if (expression !== "PK = :pk AND SK BETWEEN :start AND :end") {
        throw new Error(`fake DynamoDB: unsupported key condition ${String(expression)}`);
      }
      const values = command.input.ExpressionAttributeValues as Record<string, string>;
      const start = values[":start"]!;
      const end = values[":end"]!;
      const startAfter = (command.input.ExclusiveStartKey as { SK?: string } | undefined)?.SK;
      const matching = [...table.values()]
        .filter(
          (item) =>
            item.PK === values[":pk"] &&
            String(item.SK) >= start &&
            String(item.SK) <= end &&
            (startAfter === undefined || String(item.SK) > startAfter),
        )
        .sort((a, b) => (String(a.SK) < String(b.SK) ? -1 : 1));
      const page = matching.slice(0, queryPageSize);
      const last = page[page.length - 1];
      return {
        Items: clone(page),
        ...(matching.length > page.length && last
          ? { LastEvaluatedKey: { PK: last.PK, SK: last.SK } }
          : {}),
      };
    }
    throw new Error(`fake DynamoDB: ${name} is a write; this read path must never write`);
  },
};

type StreakRepoModule = typeof import("@/app/app/api/book/_lib/streak-repo");
let realStreakRepo: StreakRepoModule | null = null;

Module._load = function patchedLoad(
  request: string,
  parent: unknown,
  isMain: boolean,
) {
  if (request === "server-only") return {};

  if (request === "@/app/app/api/book/_lib/account-guard") {
    return {
      requireActiveBookUser: async () => {
        accountGuardCalls += 1;
        if (accountGuardError) throw accountGuardError;
        return { sub: "user-1", email: "user@test" };
      },
    };
  }

  if (request === "@/app/app/api/book/_lib/env" || request === "./env") {
    return {
      getBookTableName: async () => "book-table-test",
      getAppBaseUrl: async () => "https://app.chapterflow.ca",
    };
  }

  if (request === "@/app/app/api/_lib/aws") {
    return { ddbDoc: fakeDdb };
  }

  if (request === "@/app/app/api/book/_lib/flow-points-repo") {
    return {
      awardFlowPoints: async () => {
        throw new Error("streak route tests never award points");
      },
      getUserFlowPointsState: async () => {
        throw new Error("streak route tests never read the points balance");
      },
    };
  }

  if (request === "@/app/app/api/book/_lib/repo") {
    return { getUserSettingsItem };
  }

  if (request === "@/app/app/api/book/_lib/streak-repo") {
    // The real module (its read helpers run against fakeDdb), with the
    // create-on-read self-read and the purchase replaced by spies.
    realStreakRepo ??= originalLoad.call(this, request, parent, isMain) as StreakRepoModule;
    return {
      ...realStreakRepo,
      getOrCreateStreak,
      purchaseStreakShield,
    };
  }

  return originalLoad.call(this, request, parent, isMain);
};

let GET: typeof import("./route").GET;
let POST: typeof import("./route").POST;

before(async () => {
  ({ GET, POST } = await import("./route"));
});

beforeEach(() => {
  accountGuardError = null;
  accountGuardCalls = 0;
  purchaseStreakShield.calls.length = 0;
  getOrCreateStreak.calls.length = 0;
  getUserSettingsItem.calls.length = 0;
  streakRow = storedStreakRow();
  storedSettings = null;
  table.clear();
  sentCommands.length = 0;
  queryPageSize = 1000;
});

after(() => {
  Module._load = originalLoad;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function streakRequest(body?: string): Request {
  return new Request("https://app.chapterflow.ca/app/api/book/me/streak", {
    method: "POST",
    headers: {
      authorization: `Bearer ${FAKE_JWT}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  });
}

async function assertValidationError(
  body: string,
  expectedCode: "invalid_action" | "invalid_input" | "invalid_json",
): Promise<void> {
  const response = await POST(streakRequest(body));
  assert.equal(response.status, 400);
  const payload = (await response.json()) as {
    error?: { code?: string; message?: string; requestId?: string };
  };
  assert.equal(payload.error?.code, expectedCode);
  assert.equal(typeof payload.error?.message, "string");
  assert.equal(typeof payload.error?.requestId, "string");
  assert.equal(
    purchaseStreakShield.calls.length,
    0,
    "invalid input must never spend Insight Points",
  );
}

test("missing body keeps the documented purchase_shield default", async () => {
  const response = await POST(streakRequest());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    shieldsHeld: 2,
    balance: 125,
    message:
      "Streak Shield purchased. It will automatically protect your streak if you miss a day.",
  });
  assert.deepEqual(purchaseStreakShield.calls, [["book-table-test", "user-1"]]);
});

test("explicit empty body returns invalid_json without purchasing", async () => {
  await assertValidationError("", "invalid_json");
});

test("explicit purchase_shield action purchases exactly once", async () => {
  const response = await POST(
    streakRequest(JSON.stringify({ action: "purchase_shield" })),
  );
  assert.equal(response.status, 200);
  assert.equal(purchaseStreakShield.calls.length, 1);
});

test("unknown action returns invalid_action without purchasing", async () => {
  await assertValidationError(
    JSON.stringify({ action: "foo" }),
    "invalid_action",
  );
});

test("numeric action returns invalid_input without purchasing", async () => {
  await assertValidationError(
    JSON.stringify({ action: 123 }),
    "invalid_input",
  );
});

test("overlong action returns invalid_input without purchasing", async () => {
  await assertValidationError(
    JSON.stringify({ action: "x".repeat(51) }),
    "invalid_input",
  );
});

test("non-object body returns invalid_json without purchasing", async () => {
  await assertValidationError(JSON.stringify(["purchase_shield"]), "invalid_json");
});

test("malformed non-empty JSON returns invalid_json without purchasing", async () => {
  await assertValidationError('{"action":', "invalid_json");
});

test("inactive-account guard error uses the real route envelope and never purchases", async () => {
  accountGuardError = new BookApiError(
    403,
    "account_inactive",
    "An active account is required.",
  );

  const response = await POST(streakRequest());
  assert.equal(response.status, 403);
  const payload = (await response.json()) as {
    error?: { code?: string; message?: string; requestId?: string };
  };
  assert.equal(payload.error?.code, "account_inactive");
  assert.equal(payload.error?.message, "An active account is required.");
  assert.equal(typeof payload.error?.requestId, "string");
  assert.equal(purchaseStreakShield.calls.length, 0);
});

// ── GET /book/me/streak: 30-day history (W1-BE-PROFILE-PREFS stage 2, target I) ──

const MINUTE_MS = 60_000;

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function utcDaysBefore(dayKey: string, days: number): string {
  const date = new Date(`${dayKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

function seedReadingDay(dayKey: string, totalActiveMs: number, userId = "user-1"): void {
  // Same item shape as book-metrics-repo.ts addReadingDayActivity (the writer
  // behind me/reading-sessions/route.ts), keyed by keys.ts readingDaySk.
  seed({
    PK: bookUserPk(userId),
    SK: readingDaySk(dayKey),
    entity: "BOOK_USER_READING_DAY",
    userId,
    dayKey,
    totalActiveMs,
    updatedAt: `${dayKey}T12:00:00.000Z`,
    lastActivityAt: `${dayKey}T12:00:00.000Z`,
  });
}

function streakGetRequest(query = ""): Request {
  return new Request(`https://app.chapterflow.ca/app/api/book/me/streak${query}`, {
    method: "GET",
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

type StreakGetBody = {
  currentStreak: number;
  longestStreak: number;
  lastActiveDate: string | null;
  shieldsHeld: number;
  consistencyScore: number;
  consistencyLast30: Array<{ date: string; minutesRead: number }> | null;
  consistencyTimezone: string;
  nextMilestone: { days: number; ip: number; daysRemaining: number } | null;
  milestonesReached: number[];
};

/**
 * Runs `body(today)` with reading days seeded relative to the UTC date, and
 * retries once if the request crossed UTC midnight (the route reads the clock).
 */
async function getStreakOnStableUtcDay(
  seedFor: (today: string) => void,
): Promise<{ today: string; status: number; body: StreakGetBody }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const today = utcToday();
    table.clear();
    sentCommands.length = 0;
    seedFor(today);
    const response = await GET(streakGetRequest());
    const body = (await response.json()) as StreakGetBody;
    if (utcToday() === today) return { today, status: response.status, body };
  }
  throw new Error("the UTC date changed twice during one test");
}

const BASE_STREAK_KEYS = [
  "consistencyScore",
  "currentStreak",
  "lastActiveDate",
  "longestStreak",
  "milestonesReached",
  "nextMilestone",
  "shieldsHeld",
];

test("GET keeps every base field with its name, type and meaning, and adds the history", async () => {
  const { status, body } = await getStreakOnStableUtcDay(() => {});
  assert.equal(status, 200);
  assert.deepEqual(
    Object.keys(body).sort(),
    [...BASE_STREAK_KEYS, "consistencyLast30", "consistencyTimezone"].sort(),
  );
  assert.equal(body.currentStreak, 3);
  assert.equal(body.longestStreak, 9);
  assert.equal(body.lastActiveDate, "2026-09-26");
  assert.equal(body.shieldsHeld, 1);
  // Base meaning: the stored numeric count as a percentage of 30 days (12/30).
  assert.equal(body.consistencyScore, 40);
  // Base meaning: the next STREAK_MILESTONES threshold above currentStreak.
  assert.deepEqual(body.nextMilestone, { days: 7, ip: 50, daysRemaining: 4 });
  assert.deepEqual(body.milestonesReached, [3]);
  // The route still self-reads through getOrCreateStreak, as at the base.
  assert.equal(accountGuardCalls, 1, "the auth guard runs");
  assert.deepEqual(getOrCreateStreak.calls, [["book-table-test", "user-1"]]);
  assert.deepEqual(getUserSettingsItem.calls, [["book-table-test", "user-1"]]);
});

test("route: consistencyLast30 has 30 unique oldest-first UTC dates ending today", async () => {
  const { today, status, body } = await getStreakOnStableUtcDay((day) => {
    seedReadingDay(day, 12 * MINUTE_MS);
    seedReadingDay(utcDaysBefore(day, 5), 30_000);
    seedReadingDay(utcDaysBefore(day, 29), 3 * MINUTE_MS);
    // Outside the window, and another user's row inside it: never reported.
    seedReadingDay(utcDaysBefore(day, 30), 45 * MINUTE_MS);
    seedReadingDay(day, 99 * MINUTE_MS, "user-2");
  });
  assert.equal(status, 200);
  assert.equal(body.consistencyTimezone, "UTC");
  const history = body.consistencyLast30;
  assert.ok(Array.isArray(history), "recorded history is an array");
  assert.equal(history.length, 30);
  assert.equal(new Set(history.map((day) => day.date)).size, 30);
  const expectedDates = Array.from({ length: 30 }, (_, i) => utcDaysBefore(today, 29 - i));
  assert.deepEqual(
    history.map((day) => day.date),
    expectedDates,
    "oldest first, consecutive, ending at today's UTC date",
  );
  const byDate = new Map(history.map((day) => [day.date, day.minutesRead]));
  assert.equal(byDate.get(today), 12);
  assert.equal(byDate.get(utcDaysBefore(today, 5)), 1, "sub-minute activity reports 1 minute");
  assert.equal(byDate.get(utcDaysBefore(today, 29)), 3);
  assert.equal(
    history.filter((day) => day.minutesRead > 0).length,
    3,
    "every other day in the window has no READINGDAY row and reports 0",
  );
});

test("route: the history read is one bounded READINGDAY range query and writes nothing", async () => {
  const { today } = await getStreakOnStableUtcDay((day) => {
    seedReadingDay(day, MINUTE_MS);
  });
  // getOrCreateStreak and the settings getter are spies here, so every command
  // the fake saw came from the history read.
  assert.deepEqual(
    sentCommands.map((command) => command.name),
    ["QueryCommand"],
    "exactly one read command and no write",
  );
  const query = sentCommands[0]!.input;
  assert.equal(query.KeyConditionExpression, "PK = :pk AND SK BETWEEN :start AND :end");
  assert.deepEqual(query.ExpressionAttributeValues, {
    ":pk": bookUserPk("user-1"),
    ":start": readingDaySk(utcDaysBefore(today, 29)),
    ":end": readingDaySk(today),
  });
  assert.notEqual(query.Select, "COUNT");
});

test("route: a paginated range is read to the end", async () => {
  queryPageSize = 7;
  const { today, body } = await getStreakOnStableUtcDay((day) => {
    for (let back = 0; back < 20; back += 1) seedReadingDay(utcDaysBefore(day, back), 2 * MINUTE_MS);
  });
  queryPageSize = 1000;
  assert.ok(Array.isArray(body.consistencyLast30));
  const read = body.consistencyLast30.filter((day) => day.minutesRead === 2).map((day) => day.date);
  assert.equal(read.length, 20, "no page is dropped");
  assert.equal(read[read.length - 1], today);
  assert.equal(sentCommands.filter((command) => command.name === "QueryCommand").length, 3);
  assert.ok(sentCommands.every((command) => command.name === "QueryCommand"));
});

test("route: saveReadingHistory false yields null and skips the reading-day query", async () => {
  storedSettings = { privacy: { saveReadingHistory: false } };
  const { status, body } = await getStreakOnStableUtcDay((day) => {
    // Rows written before the user switched history off are not vouched for.
    seedReadingDay(day, 12 * MINUTE_MS);
  });
  assert.equal(status, 200);
  assert.equal(body.consistencyLast30, null);
  assert.equal(body.consistencyTimezone, "UTC");
  assert.equal(sentCommands.length, 0, "no reading-day query when history is not recorded");
  assert.deepEqual(getUserSettingsItem.calls, [["book-table-test", "user-1"]]);
  // Base fields are unaffected by the privacy setting.
  assert.equal(body.currentStreak, 3);
  assert.equal(body.consistencyScore, 40);
});

test("route: saveReadingHistory true or absent yields the day array", async () => {
  storedSettings = { privacy: { saveReadingHistory: true } };
  const on = await getStreakOnStableUtcDay(() => {});
  assert.ok(Array.isArray(on.body.consistencyLast30));
  storedSettings = { reading: { defaultDepth: "medium" } };
  const absent = await getStreakOnStableUtcDay(() => {});
  assert.ok(Array.isArray(absent.body.consistencyLast30));
});

test("route: consistencyLast30 is never the stored numeric count", async () => {
  streakRow = storedStreakRow({ consistencyLast30: 30 });
  const { body } = await getStreakOnStableUtcDay(() => {});
  assert.notEqual(typeof body.consistencyLast30, "number");
  assert.ok(Array.isArray(body.consistencyLast30));
  assert.ok(body.consistencyLast30.every((day) => day.minutesRead === 0));
  assert.equal(body.consistencyScore, 100, "the stored count still drives consistencyScore");
});

test("GET guard error uses the route envelope and reads nothing", async () => {
  accountGuardError = new BookApiError(401, "unauthorized", "Sign in required.");
  const response = await GET(streakGetRequest());
  assert.equal(response.status, 401);
  const payload = (await response.json()) as { error?: { code?: string; requestId?: string } };
  assert.equal(payload.error?.code, "unauthorized");
  assert.equal(typeof payload.error?.requestId, "string");
  assert.equal(getOrCreateStreak.calls.length, 0);
  assert.equal(getUserSettingsItem.calls.length, 0);
  assert.equal(sentCommands.length, 0);
});

// ── streak-repo read-only helpers (for W2-BE-READING-DAY and the stage-3 public profile) ──

test("readStreakSnapshot returns the stored row and never creates one", async () => {
  assert.ok(realStreakRepo, "the real streak-repo module was loaded");
  const { readStreakSnapshot } = realStreakRepo;
  seed({
    PK: bookUserPk("user-2"),
    SK: streakSk(),
    entity: "BOOK_USER_STREAK",
    ...storedStreakRow({ userId: "user-2", currentStreak: 5, streakShieldsHeld: 2 }),
  });
  const stored = await readStreakSnapshot("book-table-test", "user-2");
  assert.ok(stored);
  assert.equal(stored.userId, "user-2");
  assert.equal(stored.currentStreak, 5);
  assert.equal(stored.streakShieldsHeld, 2);
  assert.equal(stored.consistencyLast30, 12);

  // No row: null (unknown), never a fabricated zero streak, and no Put. The
  // fake throws on any write, so a create-on-read regression fails here.
  const missing = await readStreakSnapshot("book-table-test", "user-3");
  assert.equal(missing, null);
  assert.deepEqual(
    sentCommands.map((command) => command.name),
    ["GetCommand", "GetCommand"],
  );
  assert.deepEqual(sentCommands[1]!.input.Key, { PK: bookUserPk("user-3"), SK: streakSk() });
  assert.equal(getOrCreateStreak.calls.length, 0);
});

test("listReadingDaysInRange reads only the inclusive key range it is given", async () => {
  assert.ok(realStreakRepo, "the real streak-repo module was loaded");
  const { listReadingDaysInRange } = realStreakRepo;
  seedReadingDay("2026-09-01", 1_000);
  seedReadingDay("2026-09-02", 2_000);
  seedReadingDay("2026-09-10", 3_000);
  seedReadingDay("2026-09-11", 4_000);
  seed({ PK: bookUserPk("user-1"), SK: streakSk(), currentStreak: 1 });
  const rows = await listReadingDaysInRange("book-table-test", "user-1", "2026-09-02", "2026-09-10");
  assert.deepEqual(rows, [
    { dayKey: "2026-09-02", totalActiveMs: 2_000 },
    { dayKey: "2026-09-10", totalActiveMs: 3_000 },
  ]);
  assert.deepEqual(sentCommands.map((command) => command.name), ["QueryCommand"]);
  await assert.rejects(
    () => listReadingDaysInRange("book-table-test", "user-1", "2026-09-10", "2026-09-02"),
    /range/,
    "an inverted range is refused, never widened",
  );
  await assert.rejects(
    () => listReadingDaysInRange("book-table-test", "user-1", "2026-09-02", "9999-99-99"),
    /range/,
    "a malformed bound is refused, never an unbounded scan",
  );
});

// ── W2-BE-READING-DAY stage 2: the window follows the reader's zone (G, J) ───
//
// Invariant 14: the request may carry `timezone`; it is resolved by the shared
// rule (request, then the streak row's stored lastActiveTimezone from the row
// this route already reads, then "UTC"). consistencyLast30 is the 30 dates
// ending at today in that zone, and consistencyTimezone names it. The clock is
// pinned (node:test Date mock) to 2026-09-27T02:30Z: 22:30 on the 26th in
// Toronto, 11:30 on the 27th in Tokyo, the 27th in UTC.

const PINNED_NOW = "2026-09-27T02:30:00.000Z";

function daysEndingAt(today: string): string[] {
  return Array.from({ length: 30 }, (_, i) => utcDaysBefore(today, 29 - i));
}

async function getStreakAt(
  t: { mock: { timers: { enable: (options: { apis: Array<"Date">; now: number }) => void } } },
  query: string,
): Promise<{ status: number; body: StreakGetBody }> {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(PINNED_NOW) });
  const response = await GET(streakGetRequest(query));
  return { status: response.status, body: (await response.json()) as StreakGetBody };
}

function assertWindow(body: StreakGetBody, today: string, zone: string): void {
  assert.equal(body.consistencyTimezone, zone);
  assert.ok(Array.isArray(body.consistencyLast30));
  assert.deepEqual(
    body.consistencyLast30.map((day) => day.date),
    daysEndingAt(today),
    `30 dates ending at today in ${zone}`,
  );
}

function assertBoundedRead(today: string): void {
  const queries = sentCommands.filter((command) => command.name === "QueryCommand");
  assert.equal(queries.length, 1, "one bounded reading-day query");
  assert.deepEqual(queries[0]!.input.ExpressionAttributeValues, {
    ":pk": bookUserPk("user-1"),
    ":start": readingDaySk(utcDaysBefore(today, 29)),
    ":end": readingDaySk(today),
  });
}

describe("G. streak window in the resolved zone", () => {
  test("consistencyLast30 ends at today in the resolved zone and consistencyTimezone names it", async (t) => {
    seedReadingDay("2026-09-26", 12 * MINUTE_MS);
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);
    const { status, body } = await getStreakAt(t, "?timezone=America%2FToronto");
    assert.equal(status, 200);
    assertWindow(body, "2026-09-26", "America/Toronto");
    assert.equal(body.consistencyLast30?.[29]?.minutesRead, 12, "today in Toronto is the 26th");
    assert.equal(
      body.consistencyLast30?.some((day) => day.date === "2026-09-27"),
      false,
      "the UTC date (tomorrow in Toronto) is not in the window",
    );
    assertBoundedRead("2026-09-26");
  });

  test("the same instant in Asia/Tokyo ends the window on the 27th", async (t) => {
    seedReadingDay("2026-09-27", 4 * MINUTE_MS);
    const { body } = await getStreakAt(t, "?timezone=Asia/Tokyo");
    assertWindow(body, "2026-09-27", "Asia/Tokyo");
    assert.equal(body.consistencyLast30?.[29]?.minutesRead, 4);
    assertBoundedRead("2026-09-27");
  });

  test("absent timezone uses the stored lastActiveTimezone from the row the route already reads, then UTC", async (t) => {
    streakRow = storedStreakRow({ lastActiveTimezone: "America/Toronto" });
    const stored = await getStreakAt(t, "");
    assertWindow(stored.body, "2026-09-26", "America/Toronto");
    // No extra read: the stored zone comes from getOrCreateStreak's row, so
    // the only command the fake sees is the reading-day query.
    assert.deepEqual(getOrCreateStreak.calls, [["book-table-test", "user-1"]]);
    assert.deepEqual(sentCommands.map((command) => command.name), ["QueryCommand"]);

    sentCommands.length = 0;
    streakRow = storedStreakRow({ lastActiveTimezone: null });
    const fallback = await GET(streakGetRequest());
    const fallbackBody = (await fallback.json()) as StreakGetBody;
    assertWindow(fallbackBody, "2026-09-27", "UTC");
  });

  test("a valid request zone wins over the stored zone", async (t) => {
    streakRow = storedStreakRow({ lastActiveTimezone: "Asia/Tokyo" });
    const { body } = await getStreakAt(t, "?timezone=America/Toronto");
    assertWindow(body, "2026-09-26", "America/Toronto");
  });

  test("an invalid request zone is absent, and so is an invalid stored zone; neither fails the request", async (t) => {
    streakRow = storedStreakRow({ lastActiveTimezone: "Asia/Tokyo" });
    const offset = await getStreakAt(t, "?timezone=%2B05%3A00");
    assert.equal(offset.status, 200);
    assertWindow(offset.body, "2026-09-27", "Asia/Tokyo");

    for (const query of ["?timezone=Not%2FAZone", `?timezone=${"x".repeat(65)}`, "?timezone="]) {
      streakRow = storedStreakRow({ lastActiveTimezone: "Mars/Olympus_Mons" });
      const response = await GET(streakGetRequest(query));
      assert.equal(response.status, 200, `${query} never fails the request`);
      assertWindow((await response.json()) as StreakGetBody, "2026-09-27", "UTC");
    }
  });

  test("the reported zone is the canonical name", async (t) => {
    const { body } = await getStreakAt(t, "?timezone=america/toronto");
    assertWindow(body, "2026-09-26", "America/Toronto");
  });

  test("history off still reports the resolved zone, and reads no reading day", async (t) => {
    storedSettings = { privacy: { saveReadingHistory: false } };
    const { status, body } = await getStreakAt(t, "?timezone=America/Toronto");
    assert.equal(status, 200);
    assert.equal(body.consistencyLast30, null);
    assert.equal(body.consistencyTimezone, "America/Toronto");
    assert.equal(sentCommands.length, 0);
  });

  test("the base fields keep their meaning under a request zone", async (t) => {
    const { body } = await getStreakAt(t, "?timezone=America/Toronto");
    assert.deepEqual(
      Object.keys(body).sort(),
      [...BASE_STREAK_KEYS, "consistencyLast30", "consistencyTimezone"].sort(),
    );
    assert.equal(body.currentStreak, 3);
    assert.equal(body.consistencyScore, 40, "still the stored numeric count (12/30)");
    assert.notEqual(typeof body.consistencyLast30, "number");
  });
});

describe("J. reading-day rows (streak GET)", () => {
  test("pre-existing UTC rows are byte-identical after a streak GET, and are returned without timezone", async (t) => {
    // Two legacy rows (UTC dates, no timezone) and one row a W2 writer filed
    // under a Toronto date with its zone.
    const legacy = [
      { PK: bookUserPk("user-1"), SK: readingDaySk("2026-09-24"), entity: "BOOK_USER_READING_DAY", userId: "user-1", dayKey: "2026-09-24", totalActiveMs: 540_000, updatedAt: "2026-09-24T13:00:00.000Z", lastActivityAt: "2026-09-24T13:00:00.000Z" },
      { PK: bookUserPk("user-1"), SK: readingDaySk("2026-09-25"), entity: "BOOK_USER_READING_DAY", userId: "user-1", dayKey: "2026-09-25", totalActiveMs: 61_000, updatedAt: "2026-09-25T23:30:00.000Z", lastActivityAt: "2026-09-25T23:30:00.000Z" },
    ];
    for (const row of legacy) seed(row);
    seed({ PK: bookUserPk("user-1"), SK: readingDaySk("2026-09-26"), entity: "BOOK_USER_READING_DAY", userId: "user-1", dayKey: "2026-09-26", totalActiveMs: 60_000, updatedAt: PINNED_NOW, lastActivityAt: PINNED_NOW, timezone: "America/Toronto" });
    const before = JSON.stringify([...table.entries()].sort());

    const { status, body } = await getStreakAt(t, "?timezone=America/Toronto");
    assert.equal(status, 200);
    assert.equal(JSON.stringify([...table.entries()].sort()), before, "no row is rewritten, re-keyed or backfilled");
    assert.ok(sentCommands.every((command) => command.name === "QueryCommand"), "the GET writes nothing");

    assert.ok(Array.isArray(body.consistencyLast30));
    for (const day of body.consistencyLast30) {
      assert.deepEqual(Object.keys(day).sort(), ["date", "minutesRead"], "no timezone (or any row field) leaks into an entry");
    }
    const byDate = new Map(body.consistencyLast30.map((day) => [day.date, day.minutesRead]));
    // Legacy rows are reported under the dates they are stored under.
    assert.equal(byDate.get("2026-09-24"), 9);
    assert.equal(byDate.get("2026-09-25"), 2);
    assert.equal(byDate.get("2026-09-26"), 1);
  });
});
