// W2-BE-READING-DAY (OD-29) — seam tests for POST /book/me/reading-sessions.
//
// The route runs for real through tests/_lib/route-harness.ts. Two
// repositories run for real against an in-memory DynamoDB:
//   - book-metrics-repo.ts `addReadingDayActivity` / `listReadingDays`, so the
//     tests see the stored READINGDAY# rows themselves (targets J and E);
//   - streak-repo.ts `readStreakSnapshot`, the no-create stored-zone read
//     (target C).
// The fake answers GetCommand, an UpdateCommand on a READINGDAY# row, and the
// begins_with Query listReadingDays sends. Every other command, including any
// Put, any TransactWrite and any write to the streak row, throws, and the
// create-on-read getOrCreateStreak is a throwing spy. So "the stored-zone
// lookup creates no row" is enforced by the fake, not asserted afterwards.
//
// Process-zone independence (target D): the package lanes run this file under
// TZ=UTC and TZ=Pacific/Kiritimati; the expected keys below are the same under
// both.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { InMemoryIdempotencyStore, IDEMPOTENCY_HEADER } from "@/app/app/api/book/_lib/idempotency-core";
import { bookUserPk, readingDaySk, streakSk } from "@/app/app/api/book/_lib/keys";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const requireCjs = createRequire(import.meta.url);
const STREAK_REPO_PATH = fileURLToPath(new URL("../../_lib/streak-repo.ts", import.meta.url));
const BOOK_METRICS_REPO_PATH = fileURLToPath(new URL("../../_lib/book-metrics-repo.ts", import.meta.url));

const USER = "user-1";
const TABLE = "book-table-test";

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
function rowFor(dayKey: string): FakeItem | undefined {
  return table.get(keyOf(bookUserPk(USER), readingDaySk(dayKey)));
}

/** Applies exactly `SET a = :a, #b = :b ... ADD c :c`; anything else throws. */
function applyUpdate(base: FakeItem, input: Record<string, unknown>): FakeItem {
  const expression = String(input.UpdateExpression);
  const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
  const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
  const match = /^SET (.+) ADD (.+)$/.exec(expression);
  if (!match) throw new Error(`fake DynamoDB: unsupported UpdateExpression ${expression}`);
  const resolveName = (raw: string) => {
    if (!raw.startsWith("#")) return raw;
    const name = names[raw];
    if (!name) throw new Error(`fake DynamoDB: unbound attribute name ${raw}`);
    return name;
  };
  const resolveValue = (raw: string) => {
    if (!(raw in values)) throw new Error(`fake DynamoDB: unbound value ${raw}`);
    return values[raw];
  };
  const next = clone(base);
  for (const clause of match[1]!.split(", ")) {
    const set = /^(#?\w+) = (:\w+)$/.exec(clause);
    if (!set) throw new Error(`fake DynamoDB: unsupported SET clause ${clause}`);
    next[resolveName(set[1]!)] = resolveValue(set[2]!);
  }
  for (const clause of match[2]!.split(", ")) {
    const add = /^(#?\w+) (:\w+)$/.exec(clause);
    if (!add) throw new Error(`fake DynamoDB: unsupported ADD clause ${clause}`);
    const name = resolveName(add[1]!);
    next[name] = Number(next[name] ?? 0) + Number(resolveValue(add[2]!));
  }
  return next;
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
    if (name === "UpdateCommand") {
      const key = input.Key as { PK: string; SK: string };
      if (!String(key.SK).startsWith("READINGDAY#")) {
        throw new Error(`fake DynamoDB: an UpdateCommand on ${key.SK} is a write this route must never make`);
      }
      const next = applyUpdate(table.get(keyOf(key.PK, key.SK)) ?? { PK: key.PK, SK: key.SK }, input);
      table.set(keyOf(key.PK, key.SK), clone(next));
      return { Attributes: clone(next) };
    }
    if (name === "QueryCommand") {
      if (input.KeyConditionExpression !== "PK = :pk AND begins_with(SK, :prefix)") {
        throw new Error(`fake DynamoDB: unsupported key condition ${String(input.KeyConditionExpression)}`);
      }
      const values = input.ExpressionAttributeValues as Record<string, string>;
      const items = [...table.values()]
        .filter((item) => item.PK === values[":pk"] && String(item.SK).startsWith(values[":prefix"]!))
        .sort((a, b) => (String(a.SK) < String(b.SK) ? -1 : 1));
      return { Items: clone(items) };
    }
    throw new Error(`fake DynamoDB: ${name} is a write this route must never make`);
  },
};

const streakReads = () =>
  sent.filter((c) => c.name === "GetCommand" && (c.input.Key as { SK: string }).SK === streakSk()).length;

// ── Stubs ────────────────────────────────────────────────────────────────────

const guards = guardStub({ sub: USER, email: "user@test" });

const getOrCreateStreak = makeSpy(async () => {
  throw new Error("getOrCreateStreak creates a row: the reading-sessions route must never call it");
});
const updateStreakOnLoopComplete = makeSpy(async () => {
  throw new Error("updateStreakOnLoopComplete writes the streak row: never from reading-sessions");
});

type BookMetricsRepo = typeof import("@/app/app/api/book/_lib/book-metrics-repo");
type StreakRepo = typeof import("@/app/app/api/book/_lib/streak-repo");
let realBookMetrics: BookMetricsRepo | null = null;
let realStreakRepo: StreakRepo | null = null;
const bookMetrics = (): BookMetricsRepo => (realBookMetrics ??= requireCjs(BOOK_METRICS_REPO_PATH) as BookMetricsRepo);

type AddParams = Parameters<BookMetricsRepo["addReadingDayActivity"]>[1];
const addReadingDayActivity = makeSpy(async (tableName: string, params: AddParams) =>
  bookMetrics().addReadingDayActivity(tableName, params),
);

let settings: Record<string, unknown> = { privacy: { saveReadingHistory: true } };
const getUserSettingsItem = makeSpy(async (_tableName: string, userId: string) => ({
  userId,
  settings,
  createdAt: "",
  updatedAt: "",
}));

// Progress row for the main #630 tests (section M). The campaign tests keep no
// row, and then any progress write throws, exactly as before the main sync.
type ProgressWrite = { lastActiveAt: string; updatedAt: string };
let progressRow: Record<string, unknown> | null = null;
const upsertUserProgress = makeSpy(async (_tableName: string, _item: ProgressWrite) => {
  if (!progressRow) throw new Error("no progress row exists in these tests");
  return undefined;
});

const analyticsTrackReadingSession = makeSpy(async (_tableName: string, _params: { dayKey: string }) => {});

let idempotencyStore = new InMemoryIdempotencyStore();

const stubs: Record<string, unknown> = {
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser: guards.requireActiveBookUser },
  "@/app/app/api/book/_lib/env": {
    getBookTableName: async () => TABLE,
    getBookAnalyticsTableName: async () => "analytics-table-test",
  },
  "./env": { getBookTableName: async () => TABLE, getAppBaseUrl: async () => "http://localhost" },
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDdb },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints: async () => {
      throw new Error("reading-sessions never awards points");
    },
    getUserFlowPointsState: async () => {
      throw new Error("reading-sessions never reads points");
    },
  },
  "@/app/app/api/book/_lib/repo": {
    addReadingDayActivity,
    getUserProgress: async () => clone(progressRow),
    upsertUserProgress,
    getUserSettingsItem,
  },
  "@/app/app/api/book/_lib/analytics-repo": {
    analyticsTrackReadingSession,
    analyticsSetUserLocale: async () => {},
  },
  "@/app/app/api/book/_lib/location": { resolveLocation: async () => null },
  "@/app/app/api/book/_lib/idempotency-repo": { createDynamoIdempotencyStore: () => idempotencyStore },
};
// The real streak-repo (its no-create read runs against fakeDdb), with the
// create-on-read and the streak writer replaced by throwing spies.
Object.defineProperty(stubs, "@/app/app/api/book/_lib/streak-repo", {
  enumerable: true,
  get: () => {
    realStreakRepo ??= requireCjs(STREAK_REPO_PATH) as StreakRepo;
    return { ...realStreakRepo, getOrCreateStreak, updateStreakOnLoopComplete };
  },
});

const harness = installRouteHarness(stubs);

let POST: (req: Request) => Promise<Response>;
before(async () => {
  POST = (await import("./route")).POST;
});
after(() => harness.restore());

beforeEach(() => {
  table.clear();
  sent.length = 0;
  failStreakRead = false;
  settings = { privacy: { saveReadingHistory: true } };
  idempotencyStore = new InMemoryIdempotencyStore();
  guards.reset();
  guards.setError(null);
  addReadingDayActivity.calls.length = 0;
  getOrCreateStreak.calls.length = 0;
  updateStreakOnLoopComplete.calls.length = 0;
  getUserSettingsItem.calls.length = 0;
  analyticsTrackReadingSession.calls.length = 0;
  progressRow = null;
  upsertUserProgress.calls.length = 0;
});

function seedStreakZone(lastActiveTimezone: unknown): void {
  seed({
    PK: bookUserPk(USER),
    SK: streakSk(),
    currentStreak: 3,
    longestStreak: 9,
    lastActiveDate: "2026-09-26",
    lastActiveTimezone,
    streakShieldsHeld: 0,
    consistencyLast30: 4,
  });
}

function nativePost(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return POST(
    new Request("http://localhost/app/api/book/me/reading-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

type OkBody = {
  readingDay: Record<string, unknown>;
  trackedMinutesToday: number;
  dayKey: string;
  readingDayTimezone: string;
};

async function okBody(res: Response): Promise<OkBody> {
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text) as OkBody;
}

const repoDayKeys = () => addReadingDayActivity.calls.map((call) => call[1].dayKey);

// ── Seams ────────────────────────────────────────────────────────────────────

describe("seams", () => {
  test("the auth guard is invoked, and its BookApiError maps to the error envelope", async () => {
    guards.setError(new BookApiError(401, "unauthorized", "Sign in required."));
    const res = await nativePost({ bookId: "b", deltaMs: 60000 });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "unauthorized");
    assert.equal(guards.requireActiveBookUser.calls.length, 1);
    assert.equal(addReadingDayActivity.calls.length, 0);
  });

  test("validation errors keep the base codes, and timezone never adds one", async () => {
    const res = await nativePost({ bookId: "b", timezone: "+05:00" });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "invalid_input");
    assert.equal(body.error.message, "deltaMs must be a number.");
    const noBook = await nativePost({ deltaMs: 1, timezone: 42 });
    assert.equal(noBook.status, 400);
    assert.equal(((await noBook.json()) as { error: { message: string } }).error.message, "bookId must be a string.");
    assert.equal(addReadingDayActivity.calls.length, 0);
  });
});

// ── A. Request-zone bucketing ────────────────────────────────────────────────

describe("A. request zone", () => {
  test("reading-sessions POST with timezone files the minutes under the reader's local date", async () => {
    const toronto = await okBody(
      await nativePost({
        bookId: "book-synthetic",
        chapterId: "book-synthetic-ch01",
        deltaMs: 60000,
        occurredAt: "2026-09-27T02:30:00.000Z",
        timezone: "America/Toronto",
      }),
    );
    const tokyo = await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", timezone: "Asia/Tokyo" }),
    );
    assert.deepEqual(repoDayKeys(), ["2026-09-26", "2026-09-27"]);
    assert.equal(toronto.dayKey, "2026-09-26");
    assert.equal(toronto.readingDayTimezone, "America/Toronto");
    assert.equal(tokyo.dayKey, "2026-09-27");
    assert.equal(tokyo.readingDayTimezone, "Asia/Tokyo");
    // The parsed body reaches the repo unchanged otherwise.
    assert.equal(addReadingDayActivity.calls[0]![1].userId, USER);
    assert.equal(addReadingDayActivity.calls[0]![1].deltaMs, 60000);
    assert.equal(addReadingDayActivity.calls[0]![1].occurredAt, "2026-09-27T02:30:00.000Z");
    // A valid request zone needs no stored-zone read.
    assert.equal(streakReads(), 0);
  });

  test("the 200 carries the base keys plus dayKey and readingDayTimezone (the Contracts example)", async () => {
    const body = await okBody(
      await nativePost({
        bookId: "book-synthetic",
        chapterId: "book-synthetic-ch01",
        deltaMs: 60000,
        occurredAt: "2026-09-27T02:30:00.000Z",
        timezone: "America/Toronto",
      }),
    );
    assert.deepEqual(body, {
      readingDay: {
        userId: USER,
        dayKey: "2026-09-26",
        totalActiveMs: 60000,
        updatedAt: "2026-09-27T02:30:00.000Z",
        lastActivityAt: "2026-09-27T02:30:00.000Z",
        timezone: "America/Toronto",
      },
      trackedMinutesToday: 1,
      dayKey: "2026-09-26",
      readingDayTimezone: "America/Toronto",
    });
  });

  test("trackedMinutesToday stays the floor of the filed row's total", async () => {
    await okBody(await nativePost({ bookId: "b", deltaMs: 90_000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "America/Toronto" }));
    const second = await okBody(
      await nativePost({ bookId: "b", deltaMs: 59_000, occurredAt: "2026-09-27T03:00:00.000Z", timezone: "America/Toronto" }),
    );
    assert.equal(second.readingDay.totalActiveMs, 149_000);
    assert.equal(second.trackedMinutesToday, 2);
  });

  test("a non-canonical spelling is filed and reported under the canonical name", async () => {
    const body = await okBody(
      await nativePost({ bookId: "b", deltaMs: 1000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "america/toronto" }),
    );
    assert.equal(body.readingDayTimezone, "America/Toronto");
    assert.equal(body.dayKey, "2026-09-26");
    assert.equal(rowFor("2026-09-26")!.timezone, "America/Toronto");
  });
});

// ── B. Invalid zones ─────────────────────────────────────────────────────────

describe("B. invalid request zone", () => {
  test("an invalid timezone still records the minutes with 200 under the fallback zone", async () => {
    const invalid: unknown[] = ["+05:00", "-0400", "UTC+2", "Mars/Base", "x".repeat(65), 330, null, ["Asia/Tokyo"]];
    for (const timezone of invalid) {
      const body = await okBody(
        await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z", timezone }),
      );
      assert.equal(body.readingDayTimezone, "UTC", `timezone ${JSON.stringify(timezone)}`);
      assert.equal(body.dayKey, "2026-09-27", `timezone ${JSON.stringify(timezone)}`);
    }
    assert.equal(addReadingDayActivity.calls.length, invalid.length);
    assert.ok(repoDayKeys().every((key) => key === "2026-09-27"));
  });

  test("an invalid request zone falls back to the stored zone before UTC", async () => {
    seedStreakZone("Asia/Tokyo");
    const body = await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", timezone: "+09:00" }),
    );
    assert.equal(body.readingDayTimezone, "Asia/Tokyo");
    assert.equal(body.dayKey, "2026-09-27");
  });
});

// ── C. Stored-zone precedence ────────────────────────────────────────────────

describe("C. stored zone", () => {
  test("absent timezone uses the stored lastActiveTimezone, then UTC", async () => {
    seedStreakZone("Asia/Tokyo");
    const stored = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.deepEqual(repoDayKeys(), ["2026-09-27"]);
    assert.equal(stored.dayKey, "2026-09-27");
    assert.equal(stored.readingDayTimezone, "Asia/Tokyo");
    assert.equal(streakReads(), 1);

    table.clear();
    const none = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.equal(none.dayKey, "2026-09-26");
    assert.equal(none.readingDayTimezone, "UTC");
    assert.deepEqual(repoDayKeys(), ["2026-09-27", "2026-09-26"]);
  });

  test("an invalid stored zone is absent", async () => {
    seedStreakZone("garbage zone");
    const body = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.equal(body.readingDayTimezone, "UTC");
    assert.equal(body.dayKey, "2026-09-26");
  });

  test("the stored-zone lookup creates no row", async () => {
    // No streak row exists: a create-on-read would Put one.
    const body = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.equal(body.readingDayTimezone, "UTC");
    assert.equal(getOrCreateStreak.calls.length, 0);
    assert.equal(updateStreakOnLoopComplete.calls.length, 0);
    assert.equal(table.get(keyOf(bookUserPk(USER), streakSk())), undefined);
    // Only the streak Get and the reading-day Update reached DynamoDB.
    assert.deepEqual(
      sent.map((c) => c.name),
      ["GetCommand", "UpdateCommand"],
    );

    // With a stored Asia/Tokyo row the row is read and left byte-identical.
    seedStreakZone("Asia/Tokyo");
    const before = JSON.stringify(table.get(keyOf(bookUserPk(USER), streakSk())));
    await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.equal(JSON.stringify(table.get(keyOf(bookUserPk(USER), streakSk()))), before);
    assert.equal(getOrCreateStreak.calls.length, 0);
  });

  test("a failed stored-zone lookup falls through to UTC and never fails the request", async () => {
    seedStreakZone("Asia/Tokyo");
    failStreakRead = true;
    const body = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z" }));
    assert.equal(body.readingDayTimezone, "UTC");
    assert.equal(body.dayKey, "2026-09-26");
    assert.equal(addReadingDayActivity.calls.length, 1);
  });
});

// ── D. Process-zone independence ─────────────────────────────────────────────

describe("D. process zone", () => {
  test(`no zone anywhere keys by the UTC date of occurredAt, whatever the process zone (TZ=${process.env.TZ ?? "unset"})`, async () => {
    // 12:00Z is 2026-09-27 in Pacific/Kiritimati and 2026-09-26 in UTC.
    const body = await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T12:00:00.000Z" }));
    assert.deepEqual(repoDayKeys(), ["2026-09-26"]);
    assert.equal(body.dayKey, "2026-09-26");
  });
});

// ── Invariant 6: history off ─────────────────────────────────────────────────

describe("history off", () => {
  test("dayKey and readingDayTimezone are on the 200 when reading history is off, and no row is written", async () => {
    settings = { privacy: { saveReadingHistory: false } };
    const body = await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "America/Toronto" }),
    );
    assert.deepEqual(body, {
      readingDay: { totalActiveMs: 0 },
      trackedMinutesToday: 0,
      dayKey: "2026-09-26",
      readingDayTimezone: "America/Toronto",
    });
    assert.equal(addReadingDayActivity.calls.length, 0);
    assert.equal(sent.filter((c) => c.name !== "GetCommand").length, 0);
  });
});

// ── E. Idempotency ───────────────────────────────────────────────────────────

describe("E. idempotency", () => {
  const body = { bookId: "b", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "America/Toronto" };

  test("reading-sessions POST: a same-key retry accumulates reading time once and replays the first body", async () => {
    const first = await nativePost(body, { [IDEMPOTENCY_HEADER]: "mutation-1" });
    const firstText = await first.text();
    const retry = await nativePost(body, { [IDEMPOTENCY_HEADER]: "mutation-1" });
    const retryText = await retry.text();
    assert.equal(first.status, 200);
    assert.equal(retry.status, 200);
    assert.equal(retryText, firstText);
    assert.equal(addReadingDayActivity.calls.length, 1);
    assert.equal(rowFor("2026-09-26")!.totalActiveMs, 60000);
  });

  test("a same-key retry with a different timezone still writes once", async () => {
    const first = await okBody(await nativePost(body, { [IDEMPOTENCY_HEADER]: "mutation-2" }));
    const retry = await okBody(
      await nativePost({ ...body, timezone: "Asia/Tokyo" }, { [IDEMPOTENCY_HEADER]: "mutation-2" }),
    );
    assert.deepEqual(retry, first);
    assert.equal(retry.readingDayTimezone, "America/Toronto");
    assert.equal(addReadingDayActivity.calls.length, 1);
    assert.equal(rowFor("2026-09-27"), undefined);
    assert.equal(rowFor("2026-09-26")!.totalActiveMs, 60000);
  });

  test("different keys accumulate twice, and an absent key executes every time", async () => {
    await okBody(await nativePost(body, { [IDEMPOTENCY_HEADER]: "mutation-3" }));
    await okBody(await nativePost(body, { [IDEMPOTENCY_HEADER]: "mutation-4" }));
    assert.equal(rowFor("2026-09-26")!.totalActiveMs, 120000);
    await okBody(await nativePost(body));
    await okBody(await nativePost(body));
    assert.equal(addReadingDayActivity.calls.length, 4);
    assert.equal(rowFor("2026-09-26")!.totalActiveMs, 240000);
  });
});

// ── J. Rows ──────────────────────────────────────────────────────────────────

describe("J. reading-day rows", () => {
  const legacyRows: FakeItem[] = [
    {
      PK: bookUserPk(USER),
      SK: readingDaySk("2026-09-24"),
      entity: "BOOK_USER_READING_DAY",
      userId: USER,
      dayKey: "2026-09-24",
      totalActiveMs: 540000,
      updatedAt: "2026-09-24T13:00:00.000Z",
      lastActivityAt: "2026-09-24T13:00:00.000Z",
    },
    {
      PK: bookUserPk(USER),
      SK: readingDaySk("2026-09-25"),
      entity: "BOOK_USER_READING_DAY",
      userId: USER,
      dayKey: "2026-09-25",
      totalActiveMs: 61000,
      updatedAt: "2026-09-25T23:30:00.000Z",
      lastActivityAt: "2026-09-25T23:30:00.000Z",
    },
  ];

  test("pre-existing UTC rows are byte-identical after a POST, and are returned without timezone", async () => {
    for (const row of legacyRows) seed(row);
    const before = legacyRows.map((row) => JSON.stringify(table.get(keyOf(row.PK, row.SK))));
    await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "America/Toronto" }),
    );
    assert.deepEqual(
      legacyRows.map((row) => JSON.stringify(table.get(keyOf(row.PK, row.SK)))),
      before,
    );
    const listed = await bookMetrics().listReadingDays(TABLE, USER);
    assert.deepEqual(
      listed.map((row) => row.dayKey),
      ["2026-09-24", "2026-09-25", "2026-09-26"],
    );
    assert.equal(Object.prototype.hasOwnProperty.call(listed[0], "timezone"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(listed[1], "timezone"), false);
    assert.equal(listed[2]!.timezone, "America/Toronto");
  });

  test("a new increment records its zone on the row", async () => {
    await okBody(await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", timezone: "Asia/Tokyo" }));
    assert.equal(rowFor("2026-09-27")!.timezone, "Asia/Tokyo");
    // A legacy row that receives a new increment records the zone of that
    // increment (the latest one); its key and accumulated total are kept.
    seed(legacyRows[1]!);
    await okBody(await nativePost({ bookId: "b", deltaMs: 1000, occurredAt: "2026-09-25T12:00:00.000Z" }));
    const row = rowFor("2026-09-25")!;
    assert.equal(row.timezone, "UTC");
    assert.equal(row.totalActiveMs, 62000);
    assert.equal(row.SK, readingDaySk("2026-09-25"));
  });
});

// ── K. The web client, unchanged ─────────────────────────────────────────────

describe("K. web client", () => {
  test("a web-shaped body with a cookie session gets 200 with readingDay and trackedMinutesToday", async () => {
    // The exact body of app/book/library/hooks/useReadingSessionTracker.ts:84-92:
    // { bookId, chapterId, deltaMs, occurredAt }, no zone. The web's stored
    // zone (sent by its quiz submit and onboarding) files the minutes.
    seedStreakZone("America/Toronto");
    const res = await POST(
      new Request("http://localhost/app/api/book/me/reading-sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "id_token=x",
          origin: "http://localhost",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          bookId: "book-1",
          chapterId: "book-1-ch01",
          deltaMs: 15000,
          occurredAt: "2026-09-27T02:30:00.000Z",
        }),
      }),
    );
    const body = await okBody(res);
    assert.equal(guards.requireActiveBookUser.calls.length, 1);
    assert.equal(body.readingDay.totalActiveMs, 15000);
    assert.equal(body.readingDay.dayKey, "2026-09-26");
    assert.equal(body.trackedMinutesToday, 0);
    assert.equal(body.dayKey, "2026-09-26");
    assert.equal(body.readingDayTimezone, "America/Toronto");
    for (const key of ["readingDay", "trackedMinutesToday"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(body, key), key);
    }
  });
});

// ── L. Analytics key ─────────────────────────────────────────────────────────

describe("L. analytics", () => {
  async function analyticsDayKeyFor(body: Record<string, unknown>): Promise<string> {
    settings = { privacy: { saveReadingHistory: true, analyticsParticipation: true } };
    analyticsTrackReadingSession.calls.length = 0;
    await okBody(await nativePost(body));
    // The tracker is fire-and-forget after the response: wait for it, bounded.
    for (let i = 0; i < 100 && analyticsTrackReadingSession.calls.length === 0; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(analyticsTrackReadingSession.calls.length, 1);
    return analyticsTrackReadingSession.calls[0]![1].dayKey;
  }

  test("analytics receives the UTC date of occurredAt", async () => {
    // Toronto reader late in the evening: local 2026-09-26, UTC 2026-09-27.
    assert.equal(
      await analyticsDayKeyFor({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-27T02:30:00.000Z", timezone: "America/Toronto" }),
      "2026-09-27",
    );
    // Tokyo reader: local 2026-09-27, UTC 2026-09-26.
    assert.equal(
      await analyticsDayKeyFor({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", timezone: "Asia/Tokyo" }),
      "2026-09-26",
    );
    // No zone: 12:00Z is 2026-09-27 for a Kiritimati process, 2026-09-26 in UTC.
    assert.equal(await analyticsDayKeyFor({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T12:00:00.000Z" }), "2026-09-26");
  });
});

// ── M. The web client's localDay (main #630) ─────────────────────────────────
//
// main's seam tests for the optional `localDay` (titles and assertions kept
// verbatim from main's route.test.ts; only the stubs are this file's harness:
// a progress row and the upsertUserProgress spy, and `guards` for main's
// `guard`). They run on the real route with the in-memory DynamoDB above.

describe("M. web localDay (main #630)", () => {
  const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

  function sessionRequest(body: Record<string, unknown>): Request {
    return new Request("https://app.chapterflow.ca/app/api/book/me/reading-sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${FAKE_JWT}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  function utcDay(offsetDays = 0): string {
    return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  }

  beforeEach(() => {
    progressRow = { userId: USER, bookId: "book-1" };
  });

  test("a plausible localDay is the day the reading is filed under", async () => {
    // Pick a neighbouring UTC day that differs from the server-clock key, so the
    // assertion can only pass if localDay was used.
    const now = new Date();
    const legacy = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const localDay = utcDay(-1) !== legacy ? utcDay(-1) : utcDay(1);
    const res = await POST(sessionRequest({ bookId: "book-1", deltaMs: 5000, localDay }));
    assert.equal(res.status, 200);
    assert.equal(guards.requireActiveBookUser.calls.length, 1);
    assert.equal(addReadingDayActivity.calls.length, 1);
    assert.equal(addReadingDayActivity.calls[0]?.[1].dayKey, localDay);
  });

  test("without localDay the day comes from occurredAt, as before", async () => {
    // Midday UTC two days ago: the same date in any zone from UTC-11 to UTC+11.
    const day = utcDay(-2);
    const occurredAt = `${day}T12:00:00.000Z`;
    const res = await POST(sessionRequest({ bookId: "book-1", deltaMs: 5000, occurredAt }));
    assert.equal(res.status, 200);
    assert.equal(addReadingDayActivity.calls[0]?.[1].dayKey, day);
    assert.equal(upsertUserProgress.calls[0]?.[1].lastActiveAt, occurredAt);
  });

  test("an unparseable or future occurredAt is replaced by the server time", async () => {
    for (const occurredAt of ["not-a-date", "2999-01-01T00:00:00.000Z"]) {
      upsertUserProgress.calls.length = 0;
      const before = Date.now();
      const res = await POST(sessionRequest({ bookId: "book-1", deltaMs: 5000, occurredAt }));
      assert.equal(res.status, 200);
      const stored = upsertUserProgress.calls[0]?.[1].lastActiveAt ?? "";
      const storedMs = new Date(stored).getTime();
      assert.ok(storedMs >= before - 1000 && storedMs <= Date.now() + 1000, `${occurredAt} -> ${stored}`);
    }
  });
});

// ── N. One precedence chain for both clients (W8-BE-MAIN-SYNC) ───────────────
//
// The merge keeps both intents: a valid request `timezone` (iOS) first, then an
// accepted `localDay` (web), then the stored zone, then UTC. These pin the
// resolution itself.

describe("N. timezone and localDay together (main sync)", () => {
  function utcDay(offsetDays = 0): string {
    return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  }

  function localDateIn(zone: string, instant: Date): string {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(instant);
  }

  function webPost(body: Record<string, unknown>): Promise<Response> {
    return POST(
      new Request("http://localhost/app/api/book/me/reading-sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "id_token=x",
          origin: "http://localhost",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify(body),
      }),
    );
  }

  test("an accepted web localDay files under that day with no zone reported or stored, and analytics keeps that day", async () => {
    seedStreakZone("Asia/Tokyo"); // a stored zone that must not be consulted
    settings = { privacy: { saveReadingHistory: true, analyticsParticipation: true } };
    const localDay = utcDay(-1);
    const body = await okBody(
      await webPost({
        bookId: "book-1",
        chapterId: "book-1-ch01",
        deltaMs: 15000,
        occurredAt: new Date(Date.now() - 60_000).toISOString(),
        localDay,
      }),
    );
    assert.equal(body.dayKey, localDay);
    assert.equal(body.readingDay.dayKey, localDay);
    assert.equal(Object.prototype.hasOwnProperty.call(body, "readingDayTimezone"), false);
    assert.deepEqual(repoDayKeys(), [localDay]);
    const row = rowFor(localDay);
    assert.ok(row, "the row is filed under localDay");
    assert.equal(Object.prototype.hasOwnProperty.call(row, "timezone"), false, "no zone is stored");
    assert.equal(streakReads(), 0, "the stored zone is not read");
    for (let i = 0; i < 100 && analyticsTrackReadingSession.calls.length === 0; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(analyticsTrackReadingSession.calls.length, 1);
    assert.equal(analyticsTrackReadingSession.calls[0]![1].dayKey, localDay);
  });

  test("a valid timezone wins over localDay when a request sends both", async () => {
    const localDay = utcDay(-1);
    const occurredAt = new Date(Date.now() - 60_000).toISOString();
    // UTC+14: the local date is today or tomorrow in UTC, never yesterday.
    const expected = localDateIn("Pacific/Kiritimati", new Date(occurredAt));
    const body = await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt, timezone: "Pacific/Kiritimati", localDay }),
    );
    assert.notEqual(expected, localDay);
    assert.equal(body.dayKey, expected);
    assert.equal(body.readingDayTimezone, "Pacific/Kiritimati");
    assert.equal(rowFor(expected)!.timezone, "Pacific/Kiritimati");
  });

  test("an out-of-range or malformed localDay falls back to the stored zone, then UTC", async () => {
    for (const localDay of [utcDay(-5), utcDay(5), "2026-02-30", "26-09-26"]) {
      table.clear();
      addReadingDayActivity.calls.length = 0;
      seedStreakZone("Asia/Tokyo");
      const stored = await okBody(
        await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", localDay }),
      );
      assert.equal(stored.dayKey, "2026-09-27", `${localDay}: stored zone`);
      assert.equal(stored.readingDayTimezone, "Asia/Tokyo", `${localDay}: stored zone reported`);

      table.clear();
      const none = await okBody(
        await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2026-09-26T16:00:00.000Z", localDay }),
      );
      assert.equal(none.dayKey, "2026-09-26", `${localDay}: UTC`);
      assert.equal(none.readingDayTimezone, "UTC", `${localDay}: UTC reported`);
    }
  });

  test("a body that is not a JSON object answers 400 invalid_json with the reader wording", async () => {
    for (const raw of [null, [], "a string", 42]) {
      const res = await nativePost(raw);
      assert.equal(res.status, 400, JSON.stringify(raw));
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, "invalid_json");
      assert.equal(body.error.message, "We couldn't read that request. Please try again.");
    }
    assert.equal(addReadingDayActivity.calls.length, 0);
  });

  test("a future occurredAt with a timezone files under the server's now in that zone", async () => {
    const before = new Date();
    const body = await okBody(
      await nativePost({ bookId: "b", deltaMs: 60000, occurredAt: "2999-01-01T00:00:00.000Z", timezone: "Asia/Tokyo" }),
    );
    const after = new Date();
    const filedAt = new Date(addReadingDayActivity.calls[0]![1].occurredAt ?? "").getTime();
    assert.ok(filedAt >= before.getTime() - 1000 && filedAt <= after.getTime() + 1000, "filed at server now");
    assert.ok(
      [localDateIn("Asia/Tokyo", before), localDateIn("Asia/Tokyo", after)].includes(body.dayKey),
      `dayKey ${body.dayKey} is today in Asia/Tokyo`,
    );
    assert.equal(body.readingDayTimezone, "Asia/Tokyo");
  });
});
