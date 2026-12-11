/**
 * `/book/me/reflections/{bookId}/{chapterNumber}` route seams (W1-BE-NOTEBOOK;
 * CL-065, OD-11).
 *
 * Red-team target K: the POST persists the reflection text BEFORE awarding and
 * returns it under `reflection` next to its existing keys; the new GET returns
 * the stored text and never calls `ensureUserBookStarted` (side-effect-free).
 * Reverting the persistence leaves the GET empty after a 2xx POST; reverting the
 * GET answers 405 (no export); moving the award first breaks the order check.
 *
 * The pure core (`reflection-core.ts`) runs for real; the DynamoDB repos, the
 * account guard, env, the book-start/access seam and the award are stubbed. The
 * reflection-repo stub keeps the repo's documented semantics (latest text wins,
 * `createdAt` kept), so the route's round trip is exercised end to end.
 *
 * Every `assert.ok` carries a message: a message-less failing `assert.ok`
 * hangs `tsx --test`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { reflectionFeedbackSk } from "@/app/app/api/book/_lib/keys";
import { reflectionIdFor, simpleHash } from "@/app/app/api/book/_lib/reflection-core";
import type { BookUserReflectionItem } from "@/app/app/api/book/_lib/types";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "user-1";
const TABLE = "book-table-test";
const BOOK = "atomic-habits";
const EXAMPLE = "ex-cue-2";
const TEXT_A = "I stack the cue onto brushing my teeth.";
const TEXT_B = "I stack the cue onto my morning coffee instead.";
const guards = guardStub({ sub: USER, email: "user@test" });

/** Ordered log of the side effects the POST performs. */
let events: string[] = [];

// ── In-memory stand-ins ────────────────────────────────────────────────────────

let reflectionRows = new Map<string, BookUserReflectionItem>();
let feedbackRows = new Map<string, Record<string, unknown>>();
let listReflectionsError: Error | null = null;
let upsertError: Error | null = null;
let clock = 0;
const nextNow = () => new Date(Date.UTC(2026, 9, 1, 12, 0, clock++)).toISOString();

const rowKey = (bookId: string, chapterNumber: number, exampleId: string) =>
  `${USER}|${bookId}|${chapterNumber}|${exampleId}`;

const upsertReflection = makeSpy(
  async (
    _table: string,
    input: { userId: string; bookId: string; chapterNumber: number; exampleId: string; text: string; now: string },
  ) => {
    events.push("persist");
    if (upsertError) throw upsertError;
    const key = rowKey(input.bookId, input.chapterNumber, input.exampleId);
    const existing = reflectionRows.get(key);
    const now = nextNow();
    const stored: BookUserReflectionItem = {
      userId: input.userId,
      bookId: input.bookId,
      chapterNumber: input.chapterNumber,
      exampleId: input.exampleId,
      text: input.text,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    reflectionRows.set(key, stored);
    return stored;
  },
);
const listChapterReflectionItems = makeSpy(
  async (_table: string, userId: string, bookId: string, chapterNumber: number) => {
    if (listReflectionsError) throw listReflectionsError;
    return [...reflectionRows.values()].filter(
      (row) => row.userId === userId && row.bookId === bookId && row.chapterNumber === chapterNumber,
    );
  },
);
const listChapterReflectionFeedbackRows = makeSpy(
  async (_table: string, _userId: string, bookId: string, chapterNumber: number) =>
    [...feedbackRows.values()].filter((row) => row.bookId === bookId && row.chapterNumber === chapterNumber),
);
const exportAllReflectionItems = makeSpy(async () => {
  throw new Error("the reflections route must not read the whole account");
});
const getReflectionFeedbackCache = makeSpy(async (_table: string, _userId: string, sk: string) => {
  events.push("feedback-read");
  return feedbackRows.get(sk) ?? null;
});

const ensureUserBookStarted = makeSpy(async (_args: Record<string, unknown>) => {
  events.push("ensure-started");
  return { progress: { unlockedThroughChapterNumber: 10 } };
});
const applyStartDeviceCookie = makeSpy((response: Response, _started: unknown) => response);
const getCachedChapterValidation = makeSpy(async () => ({
  exampleIds: new Set([EXAMPLE, "ex-other"]),
  bookTitle: "Atomic Habits",
}));
let awardedSources = new Set<string>();
const awardFlowPoints = makeSpy(async (_table: string, params: { sourceId: string; amount: number }) => {
  events.push("award");
  const duplicate = awardedSources.has(params.sourceId);
  awardedSources.add(params.sourceId);
  return {
    awarded: !duplicate,
    reason: duplicate ? "duplicate" : "awarded",
    state: { points: 110 },
  };
});
const analyticsTrackFlowPointsTransaction = makeSpy(async () => undefined);

const envStub = {
  getBookTableName: async () => TABLE,
  getBookContentBucket: async () => "content-bucket-test",
  getBookAnalyticsTableName: async () => null,
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/ensure-book-started": { ensureUserBookStarted, applyStartDeviceCookie },
  "@/app/app/api/book/_lib/chapter-validation-cache": { getCachedChapterValidation },
  "@/app/app/api/book/_lib/flow-points-repo": { awardFlowPoints },
  "@/app/app/api/book/_lib/analytics-repo": { analyticsTrackFlowPointsTransaction },
  "@/app/app/api/book/_lib/reflection-repo": {
    upsertReflection,
    listChapterReflectionItems,
    listChapterReflectionFeedbackRows,
    exportAllReflectionItems,
  },
  "@/app/app/api/book/_lib/reflection-feedback-repo": { getReflectionFeedbackCache },
});

type RouteModule = Record<string, unknown>;
let routeModule: RouteModule;
type Handler = (req: Request, ctx: { params: Promise<{ bookId: string; chapterNumber: string }> }) => Promise<Response>;

before(async () => {
  routeModule = (await import("./route")) as RouteModule;
});

after(() => harness.restore());

const ALL_SPIES = [
  upsertReflection,
  listChapterReflectionItems,
  listChapterReflectionFeedbackRows,
  exportAllReflectionItems,
  getReflectionFeedbackCache,
  ensureUserBookStarted,
  applyStartDeviceCookie,
  getCachedChapterValidation,
  awardFlowPoints,
  analyticsTrackFlowPointsTransaction,
];

beforeEach(() => {
  guards.reset();
  events = [];
  reflectionRows = new Map();
  feedbackRows = new Map();
  awardedSources = new Set();
  listReflectionsError = null;
  upsertError = null;
  clock = 0;
  for (const spy of ALL_SPIES) spy.calls.length = 0;
});

// ── Request helpers ───────────────────────────────────────────────────────────

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function handler(method: "GET" | "POST"): Handler {
  const fn = routeModule[method];
  assert.equal(typeof fn, "function", `the reflections route must export ${method} (a missing export answers 405)`);
  return fn as Handler;
}

function ctx(chapterNumber = "3", bookId = BOOK) {
  return { params: Promise.resolve({ bookId, chapterNumber }) };
}

function url(chapterNumber = "3", bookId = BOOK) {
  return `https://app.chapterflow.ca/app/api/book/me/reflections/${bookId}/${chapterNumber}`;
}

async function post(body: unknown, chapterNumber = "3"): Promise<Response> {
  return handler("POST")(
    new Request(url(chapterNumber), {
      method: "POST",
      headers: { authorization: `Bearer ${FAKE_JWT}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(chapterNumber),
  );
}

async function get(chapterNumber = "3"): Promise<Response> {
  return handler("GET")(
    new Request(url(chapterNumber), { method: "GET", headers: { authorization: `Bearer ${FAKE_JWT}` } }),
    ctx(chapterNumber),
  );
}

type ErrorBody = { error?: { code?: string; requestId?: string } };

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const body = (await response.json()) as ErrorBody;
  assert.equal(response.status, status, `expected ${status} ${code}, got ${response.status} ${JSON.stringify(body)}`);
  assert.equal(body.error?.code, code, `expected error code ${code}`);
}

type Reflection = {
  reflectionId: string;
  bookId: string;
  chapterN: number;
  exampleId: string;
  text: string;
  createdAt: string;
  updatedAt: string;
  feedbackText: string | null;
};

// ── Target K ──────────────────────────────────────────────────────────────────

test("POST persists before awarding and returns reflection; GET returns it and never calls ensureUserBookStarted", async () => {
  const postResponse = await post({ exampleId: EXAMPLE, reflectionText: `  ${TEXT_A}  ` });
  const postBody = (await postResponse.json()) as Record<string, unknown>;
  assert.equal(postResponse.status, 200, `POST status ${JSON.stringify(postBody)}`);

  const persistAt = events.indexOf("persist");
  const awardAt = events.indexOf("award");
  assert.ok(persistAt >= 0, `the POST must persist the reflection text (events ${JSON.stringify(events)})`);
  assert.ok(awardAt > persistAt, `the award must run after persistence (events ${JSON.stringify(events)})`);
  assert.equal(upsertReflection.calls.length, 1, "exactly one persisted row");
  assert.deepEqual(
    { ...upsertReflection.calls[0]?.[1], now: "<now>" },
    { userId: USER, bookId: BOOK, chapterNumber: 3, exampleId: EXAMPLE, text: TEXT_A, now: "<now>" },
    "the trimmed text is persisted for this account, book, chapter and example",
  );

  // The existing keys are unchanged; `reflection` is added next to them.
  assert.equal(postBody.awarded, true);
  assert.equal(typeof postBody.amount, "number");
  assert.equal(postBody.alreadyClaimed, false);
  assert.equal(postBody.reason, "awarded");
  assert.equal(postBody.balance, 110);
  const reflection = postBody.reflection as Reflection;
  assert.ok(reflection, "the POST response carries the stored reflection");
  assert.equal(reflection.reflectionId, reflectionIdFor(BOOK, 3, EXAMPLE));
  assert.equal(reflection.text, TEXT_A);
  assert.equal(reflection.chapterN, 3);
  assert.equal(reflection.feedbackText, null);

  // GET: side-effect-free and returns what the 2xx POST stored.
  ensureUserBookStarted.calls.length = 0;
  events = [];
  const getResponse = await get();
  const getBody = (await getResponse.json()) as { reflections: Reflection[] };
  assert.equal(getResponse.status, 200, `GET status ${JSON.stringify(getBody)}`);
  assert.equal(ensureUserBookStarted.calls.length, 0, "GET never calls ensureUserBookStarted");
  assert.deepEqual(events, [], "GET performs no book start, persistence or award");
  assert.equal(upsertReflection.calls.length, 1, "GET writes nothing");
  assert.equal(awardFlowPoints.calls.length, 1, "GET awards nothing");
  assert.equal(guards.requireActiveBookUser.calls.length, 2, "both methods run the account guard");
  assert.deepEqual(getBody.reflections, [reflection], "GET returns exactly the stored reflection");
  assert.equal(getResponse.headers.get("cache-control"), "private, no-store", "a per-user read is never cached");
});

test("POST resubmission: latest text wins, createdAt is kept, and feedback for the old text is not attached", async () => {
  // AI feedback generated for TEXT_A, cached by the feedback route.
  feedbackRows.set(reflectionFeedbackSk(BOOK, 3, EXAMPLE), {
    SK: reflectionFeedbackSk(BOOK, 3, EXAMPLE),
    bookId: BOOK,
    chapterNumber: 3,
    exampleId: EXAMPLE,
    reflectionHash: simpleHash(TEXT_A),
    feedbackText: "Feedback about the first text.",
  });

  const first = (await (await post({ exampleId: EXAMPLE, reflectionText: TEXT_A })).json()) as {
    reflection: Reflection;
  };
  assert.equal(first.reflection.feedbackText, "Feedback about the first text.", "feedback for the stored text");

  const secondResponse = await post({ exampleId: EXAMPLE, reflectionText: TEXT_B });
  const second = (await secondResponse.json()) as { reflection: Reflection; alreadyClaimed: boolean };
  assert.equal(secondResponse.status, 200);
  assert.equal(second.alreadyClaimed, true, "the award stays once per example");
  assert.equal(second.reflection.text, TEXT_B, "latest text wins");
  assert.equal(second.reflection.createdAt, first.reflection.createdAt, "createdAt is kept");
  assert.ok(second.reflection.updatedAt > first.reflection.updatedAt, "updatedAt moves forward");
  assert.equal(second.reflection.feedbackText, null, "feedback for the old text is not attached to the new text");

  const { reflections } = (await (await get()).json()) as { reflections: Reflection[] };
  assert.equal(reflections.length, 1, "one row per (book, chapter, example)");
  assert.equal(reflections[0]?.text, TEXT_B);
  assert.equal(reflections[0]?.feedbackText, null);
});

test("GET returns [] only when the account has none, sorted by createdAt, scoped to the chapter", async () => {
  const empty = await get();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { reflections: [] });

  await post({ exampleId: "ex-other", reflectionText: TEXT_B });
  await post({ exampleId: EXAMPLE, reflectionText: TEXT_A });
  await post({ exampleId: EXAMPLE, reflectionText: TEXT_A }, "4");
  const { reflections } = (await (await get()).json()) as { reflections: Reflection[] };
  assert.deepEqual(
    reflections.map((r) => r.exampleId),
    ["ex-other", EXAMPLE],
    "chapter 3 only, oldest first",
  );
  assert.deepEqual(listChapterReflectionItems.calls.at(-1)?.slice(1), [USER, BOOK, 3]);
});

test("GET with a bad chapter answers 400 invalid_chapter and reads nothing", async () => {
  for (const chapter of ["0", "abc", "-2"]) {
    await expectError(await get(chapter), 400, "invalid_chapter");
  }
  assert.equal(listChapterReflectionItems.calls.length, 0, "no read for an invalid chapter");
});

test("GET fails with a 5xx when a read fails: unknown is never served as an empty list", async () => {
  listReflectionsError = new Error("DynamoDB unavailable");
  const response = await get();
  assert.ok(response.status >= 500, `a failed read must be a 5xx, got ${response.status}`);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.reflections, undefined, "no reflections list in a failed response");
});

test("GET is guarded: an inactive account gets the guard's error and nothing is read", async () => {
  guards.setError(new BookApiError(403, "account_deleted", "Account deleted."));
  await expectError(await get(), 403, "account_deleted");
  assert.equal(listChapterReflectionItems.calls.length, 0, "no read without an active account");
});

test("POST validation failures persist nothing and award nothing", async () => {
  await expectError(await post({ exampleId: EXAMPLE, reflectionText: "too short" }), 400, "empty_reflection");
  await expectError(await post({ reflectionText: TEXT_A }), 400, "invalid_example_id");
  await expectError(await post({ exampleId: "not-in-chapter", reflectionText: TEXT_A }), 400, "invalid_example_id");
  await expectError(await post({ exampleId: EXAMPLE, reflectionText: TEXT_A }, "0"), 400, "invalid_chapter");
  assert.equal(upsertReflection.calls.length, 0, "nothing persisted");
  assert.equal(awardFlowPoints.calls.length, 0, "nothing awarded");
});

test("POST: a failed persistence answers 5xx and never awards", async () => {
  upsertError = new Error("DynamoDB unavailable");
  const response = await post({ exampleId: EXAMPLE, reflectionText: TEXT_A });
  assert.ok(response.status >= 500, `a failed write must be a 5xx, got ${response.status}`);
  assert.equal(awardFlowPoints.calls.length, 0, "no award for a reflection that was not stored");
});

test("POST keeps calling ensureUserBookStarted with the interaction chapter", async () => {
  await post({ exampleId: EXAMPLE, reflectionText: TEXT_A });
  assert.equal(ensureUserBookStarted.calls.length, 1);
  const args = ensureUserBookStarted.calls[0]?.[0] as Record<string, unknown>;
  assert.equal(args.bookId, BOOK);
  assert.equal(args.interactionChapterNumber, 3);
  assert.ok(events.indexOf("ensure-started") < events.indexOf("persist"), "access is decided before persisting");
});

// W8-BE-MAIN-SYNC: main #639 gave this route's invalid_json the reader wording.
test("POST with a malformed body answers 400 invalid_json with the reader message", async () => {
  const response = await handler("POST")(
    new Request(url(), {
      method: "POST",
      headers: { authorization: `Bearer ${FAKE_JWT}`, "content-type": "application/json" },
      body: "not json {",
    }),
    ctx(),
  );
  const body = (await response.json()) as { error?: { code?: string; message?: string } };
  assert.equal(response.status, 400);
  assert.equal(body.error?.code, "invalid_json");
  assert.equal(body.error?.message, "We couldn't read that request. Please try again.");
  assert.equal(upsertReflection.calls.length, 0, "nothing persisted");
  assert.equal(awardFlowPoints.calls.length, 0, "nothing awarded");
});
