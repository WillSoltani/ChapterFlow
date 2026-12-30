import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guard = guardStub();
class StubAuthError extends Error {}

let quizState: Record<string, unknown> | null = null;
let loopRecord: Record<string, unknown> | null = null;
const awardFlowPoints = makeSpy(async (_table: string, _input: Record<string, unknown>) => ({
  awarded: true,
  state: { points: 100 },
}));

const envStub = {
  getBookContentBucket: async () => "bucket-test",
  getBookTableName: async () => "book-table-test",
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser: guard.requireActiveBookUser },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/repo": {
    getUserQuizState: async () => quizState,
    getLoopRecord: async () => loopRecord,
  },
  "@/app/app/api/book/_lib/flow-points-repo": { awardFlowPoints },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  awardFlowPoints.calls.length = 0;
  quizState = { passed: true, attemptsCount: 1, lastAttemptNumber: 1 };
  loopRecord = null;
});

after(() => {
  harness.restore();
});

async function claim() {
  const res = await POST(
    new Request("https://app.chapterflow.ca/app/api/book/me/chapters/b1/3/unlock", {
      method: "POST",
      headers: { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig" },
    }),
    { params: Promise.resolve({ bookId: "b1", chapterNumber: "3" }) },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("the claim pays what the pass recorded, under the key quiz submit uses", async () => {
  loopRecord = { loopCompleteIPAmount: 60, learningMode: "challenge", isFirstAttempt: true };
  const { status, body } = await claim();
  assert.equal(status, 200);
  assert.equal(body.amount, 60);
  const input = awardFlowPoints.calls[0]?.[1];
  assert.equal(input?.sourceType, "loop_complete");
  assert.equal(input?.sourceId, "b1:3");
});

test("a record with only step markers is paid from the quiz state", async () => {
  // The record write failed at the pass, and a later step marker created the row.
  loopRecord = { streakUpdatedAt: "2026-12-29T10:00:00.000Z" };
  const first = await claim();
  assert.equal(first.status, 200);
  assert.equal(first.body.amount, 40);

  quizState = { passed: true, attemptsCount: 3, lastAttemptNumber: 3 };
  const retry = await claim();
  assert.equal(retry.body.amount, 25);
});

test("no pass or no record pays nothing", async () => {
  assert.equal((await claim()).status, 400);
  quizState = { passed: false };
  loopRecord = { loopCompleteIPAmount: 40 };
  assert.equal((await claim()).status, 400);
  assert.equal(awardFlowPoints.calls.length, 0);
});
