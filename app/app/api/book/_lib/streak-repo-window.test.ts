import { before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
// keys.ts is pure (no server-only / AWS imports): imported REAL so the seeded
// and expected keys are built by the same helpers streak-repo.ts uses.
import { bookUserPk, readingDaySk, streakSk } from "@/app/app/api/book/_lib/keys";

// W2-BE-READING-DAY stage 2, red-team target I (invariant 16).
//
// The streak row's numeric `consistencyLast30` (it drives consistencyScore)
// must count READINGDAY rows inside exactly the 30 dates ending at the `today`
// that updateStreakOnLoopComplete computed in the reader's zone, with a closed
// upper bound. At the base it counted from the UTC date of "now − 30×24 h" to
// `READINGDAY#9999-99-99`, so a row at local today−30 (for a reader east of
// UTC) or at local tomorrow (a reader west of UTC, or an outbox row keyed
// ahead) was counted, and the count could reach 31.
//
// This file drives the REAL streak-repo.ts against an in-memory fake DynamoDB
// (as streak-repo-concurrency.test.ts does) whose COUNT query honours the
// sort-key BETWEEN. The clock is pinned with the node:test Date mock so the
// reader's local today is known for each zone.

const require = createRequire(import.meta.url);
const Module = require("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = Module._load;

type FakeItem = Record<string, unknown>;
type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

const store = new Map<string, FakeItem>();
const countQueries: Array<Record<string, unknown>> = [];
const updates: Array<Record<string, unknown>> = [];

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function storeKey(pk: string, sk: string): string {
  return `${pk}|${sk}`;
}

// The loop-complete write's guard, evaluated for exactly the expressions
// streak-repo.ts sends on the no-consumption path; anything else throws so a
// drift in the write cannot pass silently.
const LAST_ACTIVE_GUARD = "(attribute_not_exists(lastActiveDate) OR lastActiveDate = :prevLad)";

function applySet(expression: string, item: FakeItem, values: Record<string, unknown>): FakeItem {
  if (!expression.startsWith("SET ") || expression.includes(" ADD ")) {
    throw new Error(`fake DynamoDB: unsupported update ${expression}`);
  }
  const next = { ...item };
  for (const pair of expression.slice(4).split(",")) {
    const match = /^\s*(\w+)\s*=\s*(:\w+)\s*$/.exec(pair);
    if (!match || !(match[2]! in values)) throw new Error(`fake DynamoDB: unsupported SET ${pair}`);
    next[match[1]!] = values[match[2]!];
  }
  return next;
}

const fakeDdb = {
  async send(command: FakeCommand): Promise<Record<string, unknown>> {
    const name = command.constructor.name;
    if (name === "GetCommand") {
      const key = command.input.Key as { PK: string; SK: string };
      return { Item: clone(store.get(storeKey(key.PK, key.SK))) };
    }
    if (name === "QueryCommand") {
      if (command.input.Select !== "COUNT") {
        throw new Error("fake DynamoDB: the loop-complete path only counts reading days");
      }
      if (command.input.KeyConditionExpression !== "PK = :pk AND SK BETWEEN :start AND :end") {
        throw new Error(`fake DynamoDB: unsupported key condition ${String(command.input.KeyConditionExpression)}`);
      }
      countQueries.push(clone(command.input));
      const values = command.input.ExpressionAttributeValues as Record<string, string>;
      const count = [...store.values()].filter(
        (item) =>
          item.PK === values[":pk"] &&
          String(item.SK) >= values[":start"]! &&
          String(item.SK) <= values[":end"]!,
      ).length;
      return { Count: count };
    }
    if (name === "UpdateCommand") {
      updates.push(clone(command.input));
      const key = command.input.Key as { PK: string; SK: string };
      const values = (command.input.ExpressionAttributeValues as Record<string, unknown>) ?? {};
      if (command.input.ConditionExpression !== LAST_ACTIVE_GUARD) {
        throw new Error(`fake DynamoDB: unsupported condition ${String(command.input.ConditionExpression)}`);
      }
      const existing = store.get(storeKey(key.PK, key.SK));
      if (existing && "lastActiveDate" in existing && existing.lastActiveDate !== values[":prevLad"]) {
        throw Object.assign(new Error("ConditionalCheckFailedException"), {
          name: "ConditionalCheckFailedException",
        });
      }
      store.set(
        storeKey(key.PK, key.SK),
        clone(applySet(String(command.input.UpdateExpression), existing ?? { PK: key.PK, SK: key.SK }, values)),
      );
      return {};
    }
    throw new Error(`fake DynamoDB: ${name} is not expected on this path`);
  },
};

Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "server-only") return {};
  if (request === "@/app/app/api/_lib/aws") return { ddbDoc: fakeDdb };
  if (request === "@/app/app/api/book/_lib/flow-points-repo") {
    return {
      awardFlowPoints: async () => ({ awarded: true, reason: null, state: { points: 0 } }),
      getUserFlowPointsState: async () => ({ points: 0 }),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let updateStreakOnLoopComplete: typeof import("./streak-repo").updateStreakOnLoopComplete;

before(async () => {
  ({ updateStreakOnLoopComplete } = await import("./streak-repo"));
});

const TABLE = "book-table-test";
const USER_ID = "user-1";
const PINNED_NOW = "2026-09-27T02:30:00.000Z";

function addDays(dayKey: string, offset: number): string {
  const date = new Date(`${dayKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function seedStreak(lastActiveDate: string, timezone: string): void {
  store.set(storeKey(bookUserPk(USER_ID), streakSk()), {
    PK: bookUserPk(USER_ID),
    SK: streakSk(),
    entity: "BOOK_USER_STREAK",
    userId: USER_ID,
    currentStreak: 1,
    longestStreak: 1,
    lastActiveDate,
    lastActiveTimezone: timezone,
    streakShieldsHeld: 0,
    shieldUsedDates: [],
    consistencyLast30: 0,
    consistencyAbove80Since: null,
    milestonesReached: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

function seedReadingDay(dayKey: string, userId = USER_ID): void {
  store.set(storeKey(bookUserPk(userId), readingDaySk(dayKey)), {
    PK: bookUserPk(userId),
    SK: readingDaySk(dayKey),
    entity: "BOOK_USER_READING_DAY",
    userId,
    dayKey,
    totalActiveMs: 60_000,
    updatedAt: `${dayKey}T12:00:00.000Z`,
    lastActivityAt: `${dayKey}T12:00:00.000Z`,
  });
}

function storedCount(): unknown {
  return store.get(storeKey(bookUserPk(USER_ID), streakSk()))?.consistencyLast30;
}

beforeEach(() => {
  store.clear();
  countQueries.length = 0;
  updates.length = 0;
});

// At 2026-09-27T02:30Z: 22:30 on the 26th in Toronto, 15:30 on the 26th in
// Pago Pago (UTC-11), the 27th in UTC, Tokyo and Kiritimati (UTC+14).
const LOCAL_TODAY_AT_PINNED_NOW = [
  ["UTC", "2026-09-27"],
  ["America/Toronto", "2026-09-26"],
  ["Asia/Tokyo", "2026-09-27"],
  ["Pacific/Kiritimati", "2026-09-27"],
  ["Pacific/Pago_Pago", "2026-09-26"],
] as const;

for (const [timezone, today] of LOCAL_TODAY_AT_PINNED_NOW) {
  test(`computeConsistencyLast30 counts only the 30 dates ending at the update's local today (${timezone})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(PINNED_NOW) });
    seedStreak(addDays(today, -1), timezone);
    seedReadingDay(addDays(today, -30)); // one date before the window: excluded
    seedReadingDay(addDays(today, -29)); // the window's first date: counted
    seedReadingDay(today); // the update's local today: counted
    seedReadingDay(addDays(today, 1)); // tomorrow in the reader's zone: excluded
    seedReadingDay(today, "user-2"); // another reader's row: excluded

    const result = await updateStreakOnLoopComplete(TABLE, USER_ID, timezone);

    assert.equal(result.streak.lastActiveDate, today, "the update's today is the local date");
    assert.equal(result.streak.consistencyLast30, 2, "today-29 and today only");
    assert.equal(storedCount(), 2, "the stored count is the same window's");
    assert.equal(countQueries.length, 1);
    assert.deepEqual(countQueries[0]!.ExpressionAttributeValues, {
      ":pk": bookUserPk(USER_ID),
      ":start": readingDaySk(addDays(today, -29)),
      ":end": readingDaySk(today),
    }, "a closed window of exactly the 30 dates ending at today");
  });
}

test("the stored count is capped at 30 dates (it could reach 31 before)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(PINNED_NOW) });
  const today = "2026-09-26";
  seedStreak(addDays(today, -1), "America/Toronto");
  for (let offset = -40; offset <= 3; offset += 1) seedReadingDay(addDays(today, offset));

  const result = await updateStreakOnLoopComplete(TABLE, USER_ID, "America/Toronto");

  assert.equal(result.streak.consistencyLast30, 30);
  assert.equal(storedCount(), 30);
});

test("an unresolvable stored zone keeps getTodayInTimezone's UTC fallback, and the window ends at that same today", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(PINNED_NOW) });
  const today = "2026-09-27";
  seedStreak(addDays(today, -1), "Not/AZone");
  seedReadingDay(addDays(today, -30));
  seedReadingDay(addDays(today, -29));
  seedReadingDay(today);
  seedReadingDay(addDays(today, 1));

  const result = await updateStreakOnLoopComplete(TABLE, USER_ID, "Not/AZone");

  assert.equal(result.streak.lastActiveDate, today);
  assert.equal(result.streak.consistencyLast30, 2);
  assert.deepEqual(countQueries[0]!.ExpressionAttributeValues, {
    ":pk": bookUserPk(USER_ID),
    ":start": readingDaySk(addDays(today, -29)),
    ":end": readingDaySk(today),
  });
});

test("an update that already counted today does not recount (the fast path is unchanged)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(PINNED_NOW) });
  seedStreak("2026-09-26", "America/Toronto");
  seedReadingDay("2026-09-26");

  const result = await updateStreakOnLoopComplete(TABLE, USER_ID, "America/Toronto");

  assert.equal(result.streak.lastActiveDate, "2026-09-26");
  assert.equal(countQueries.length, 0);
  assert.equal(updates.length, 0);
});
