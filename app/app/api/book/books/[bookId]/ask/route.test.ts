/**
 * Ask route seams (W4-BE-FOLLOWUPS, V2-23; red-team H).
 *
 * `question_limit` (HTTP 429) must carry `Retry-After` in whole seconds until the
 * next UTC midnight. The daily counter is keyed by the UTC day and the request
 * carries no time zone, so UTC is the honest reset. Both refusal sites are
 * driven: the fast-path read (count already at the cap) and the atomic reserve
 * (the conditional increment loses the race). Anthropic is never invoked: the
 * stub client's `messages.stream` throws and is asserted uncalled.
 */
import { after, afterEach, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "user-1", email: "user@test" });

let plan: "PRO" | "FREE" = "FREE";
let currentCount = 0;
let reserved = true;
// main #630: the route refuses books the reader cannot open (403 book_not_accessible)
// before the cap, so a FREE reader must hold the book in unlockedBookIds to reach it.
let unlockedBookIds: string[] = ["book-1"];

const getUserEntitlement = makeSpy(async (_t: string, _u: string) => ({ plan, unlockedBookIds }));
const getAiQuestionCount = makeSpy(async (_t: string, _u: string, _day: string) => currentCount);
const reserveDailyAiQuestionSlot = makeSpy(
  async (_t: string, _u: string, _day: string, _limit: number, _ttl: number) => reserved,
);
const getServerEnv = makeSpy(async (_name: string) => "test-key-never-used");
// Minimal authored package: one chapter with a medium variant, so the route
// reaches the atomic-reserve site (it 404s on an empty book context).
const getServerBookPackage = makeSpy(async (_id: string, _mode: string) => ({
  book: { title: "Test Book" },
  chapters: [
    {
      number: 1,
      title: "One",
      contentVariants: { medium: { chapterBreakdown: "A breakdown.", keyTakeaways: ["A point."] } },
    },
  ],
}));
// Stands in for the Anthropic client; `messages.stream` is the only model call.
// Any invocation fails the test, so Anthropic is provably never reached.
const modelStream = makeSpy(() => {
  throw new Error("Anthropic must never be invoked by a question_limit refusal");
});
const neverCalled = (name: string) => () => {
  throw new Error(`${name} must not be reached by a question_limit refusal`);
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser: guards.requireActiveBookUser },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/repo": { getUserEntitlement },
  "@/app/app/api/book/_lib/ai-ask-repo": {
    getAiQuestionCount,
    reserveDailyAiQuestionSlot,
    getCachedAiAnswer: async () => null,
    incrementCachedAiAnswerHitCount: neverCalled("incrementCachedAiAnswerHitCount"),
    putCachedAiAnswer: neverCalled("putCachedAiAnswer"),
  },
  "@/app/app/api/_lib/server-env": { getServerEnv },
  "@/app/app/api/book/_lib/book-package-source": { getServerBookPackage },
  "@/app/app/api/book/_lib/ai-config": {
    getAskBookModel: async () => "test-model-never-called",
    getAnthropicClient: async () => ({ messages: { stream: modelStream } }),
    recordAiUsage: neverCalled("recordAiUsage"),
  },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  plan = "FREE";
  currentCount = 0;
  reserved = true;
  unlockedBookIds = ["book-1"];
  for (const spy of [getUserEntitlement, getAiQuestionCount, reserveDailyAiQuestionSlot, getServerEnv, getServerBookPackage, modelStream]) {
    spy.calls.length = 0;
  }
});

afterEach(() => mock.timers.reset());

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function ask(question = "What is the main idea?"): Promise<Response> {
  const req = new Request("https://app.chapterflow.ca/app/api/book/books/book-1/ask", {
    method: "POST",
    headers: { authorization: `Bearer ${FAKE_JWT}`, "content-type": "application/json" },
    body: JSON.stringify({ question }),
  });
  return POST(req, { params: Promise.resolve({ bookId: "book-1" }) }) as unknown as Promise<Response>;
}

/** Freeze Date at an exact instant (the route schedules no timers on the refusal paths). */
function freezeClock(iso: string): void {
  mock.timers.enable({ apis: ["Date"], now: new Date(iso) });
}

/** The envelope's code and message; requestId is per-request and not compared. */
async function envelope(res: Response): Promise<{ code: string | undefined; message: string | undefined }> {
  const { code, message } = ((await res.json()) as { error?: { code?: string; message?: string } }).error ?? {};
  return { code, message };
}

// The reader wording main #639 gave the 429 (codes and statuses unchanged).
const QUESTION_LIMIT_5 = {
  code: "question_limit",
  message: "You've asked all 5 of today's questions. You can ask more tomorrow.",
};

test("question_limit carries Retry-After in seconds (fast-path site: the count is already at the cap)", async () => {
  freezeClock("2026-10-22T20:00:00.000Z"); // 4 h before the next UTC midnight
  currentCount = 5; // free-plan limit
  const res = await ask();
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), String(4 * 3600));
  assert.equal(reserveDailyAiQuestionSlot.calls.length, 0, "the fast path refused before any reserve");
  assert.deepEqual(await envelope(res), QUESTION_LIMIT_5);
  assert.equal(modelStream.calls.length, 0, "Anthropic was not invoked");
});

test("question_limit carries Retry-After in seconds (atomic-reserve site: the conditional increment loses)", async () => {
  freezeClock("2026-10-22T23:59:30.000Z"); // 30 s before the next UTC midnight
  currentCount = 0; // the stale read passes
  reserved = false; // the atomic increment fails
  const res = await ask();
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "30");
  assert.equal(reserveDailyAiQuestionSlot.calls.length, 1, "the reserve site was reached");
  assert.deepEqual(await envelope(res), QUESTION_LIMIT_5);
  assert.equal(modelStream.calls.length, 0, "Anthropic was not invoked");
});

test("Retry-After counts to the next UTC midnight, rounds fractions up and is never zero", async () => {
  currentCount = 5;
  freezeClock("2026-10-22T00:00:00.000Z"); // exactly midnight: a full day remains
  assert.equal((await ask()).headers.get("Retry-After"), "86400");
  mock.timers.reset();
  freezeClock("2026-10-22T23:59:59.500Z"); // half a second left rounds up to 1
  assert.equal((await ask()).headers.get("Retry-After"), "1");
});

test("the Pro limit appears in the message and the header still follows the UTC day", async () => {
  freezeClock("2026-10-22T12:00:00.000Z");
  plan = "PRO";
  currentCount = 20;
  const res = await ask();
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), String(12 * 3600));
  assert.equal(
    (await envelope(res)).message,
    "You've asked all 20 of today's questions. You can ask more tomorrow.",
  );
});

test("other refusals do not carry Retry-After (the header is question_limit only)", async () => {
  const res = await ask("");
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("Retry-After"), null);
});

test("a FREE reader asking about a book they have not unlocked gets 403 book_not_accessible, no Retry-After, before any count or content read", async () => {
  // W8-BE-MAIN-SYNC: pins main #630's access gate next to the campaign's Retry-After.
  plan = "FREE";
  unlockedBookIds = [];
  currentCount = 5; // would be a question_limit if the access gate did not run first
  const res = await ask();
  assert.equal(res.status, 403);
  assert.equal(res.headers.get("Retry-After"), null);
  assert.equal((await envelope(res)).code, "book_not_accessible");
  assert.equal(getAiQuestionCount.calls.length, 0, "the question count was not read");
  assert.equal(getServerBookPackage.calls.length, 0, "no content was loaded");
  assert.equal(modelStream.calls.length, 0, "Anthropic was not invoked");
});
