/**
 * `GET /book/books/{bookId}/chapters/{chapterNumber}/quiz` route seams
 * (W1-BE-NOTEBOOK; CR2-unaudited-surfaces-and-residual-contract-05).
 *
 * Red-team target N: `?prefetch=1` never calls `ensureUserBookStarted` (no
 * cursor move, no lastOpenedAt/lastActiveAt, no free-slot reservation, no
 * points, no referral activation, no device cookie). It asks the read-only
 * access check instead and serves the default-mode body and Cache-Control.
 * Target P: without `prefetch` (or with `0`/`false`) the route still calls
 * `ensureUserBookStarted` with `interactionChapterNumber`, and a value outside
 * 1/true/0/false answers 400 `invalid_input`.
 *
 * The book-start seam, content service, quiz repos, quiz-session builder,
 * guard and env are stubbed; the real
 * `withBookApiErrors` maps thrown BookApiErrors to the error envelope. Every
 * `assert.ok` carries a message: a message-less failing `assert.ok` hangs
 * `tsx --test`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "user-1";
const TABLE = "book-table-test";
const BUCKET = "content-bucket-test";
const BOOK = "atomic-habits";
const DEFAULT_CACHE_CONTROL = "private, max-age=10, stale-while-revalidate=30";
const guards = guardStub({ sub: USER, email: "user@test" });

const PROGRESS = {
  userId: USER,
  bookId: BOOK,
  currentChapterNumber: 3,
  unlockedThroughChapterNumber: 4,
  completedChapters: [1, 2],
  preferredVariant: undefined,
};
const QUIZ = {
  chapterId: `${BOOK}-ch03`,
  passingScorePercent: 70,
  questions: [
    { questionId: "q1", prompt: "Which part comes first?", choices: ["Cue", "Reward"], correctAnswerIndex: 0 },
  ],
};

let accessError: BookApiError | null = null;

const ensureUserBookStarted = makeSpy(async (_args: Record<string, unknown>) => ({
  progress: PROGRESS,
  entitlement: { plan: "FREE", unlockedBookIds: [BOOK] },
  issuedDeviceId: true,
  deviceId: "device-1",
}));
const applyStartDeviceCookie = makeSpy(
  (response: Response, started: { issuedDeviceId: boolean; deviceId: string | null }) => {
    if (started.issuedDeviceId && started.deviceId) {
      response.headers.append("Set-Cookie", `cf_device_id=${started.deviceId}; Path=/; HttpOnly`);
    }
    return response;
  },
);
const assertReadOnlyBookAccess = makeSpy(async (_args: Record<string, unknown>) => {
  if (accessError) throw accessError;
});
const getUserAccessibleQuiz = makeSpy(async (_args: Record<string, unknown>) => ({
  progress: PROGRESS,
  quiz: QUIZ,
}));
const getLocalQuizQuestions = makeSpy(async () => null);
const isLocalV12Package = makeSpy(async () => false);
const getUserQuizState = makeSpy(async () => null);
const listRecentQuizAttempts = makeSpy(async () => []);
const getUserSettingsItem = makeSpy(async () => null);
const buildQuizStateFromAttempts = makeSpy((args: Record<string, unknown>) => ({
  userId: args.userId,
  bookId: args.bookId,
  chapterNumber: args.chapterNumber,
  attemptNumber: 1,
}));
const buildQuizClientSession = makeSpy((args: { quiz: typeof QUIZ; maxQuestions: number; quizState: unknown }) => ({
  chapterId: args.quiz.chapterId,
  questions: args.quiz.questions.map((q) => ({ questionId: q.questionId, prompt: q.prompt })),
  maxQuestions: args.maxQuestions,
  quizState: args.quizState,
}));

const envStub = {
  getBookTableName: async () => TABLE,
  getBookContentBucket: async () => BUCKET,
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/ensure-book-started": {
    ensureUserBookStarted,
    applyStartDeviceCookie,
    assertReadOnlyBookAccess,
  },
  "@/app/app/api/book/_lib/content-service": {
    getUserAccessibleQuiz,
    getLocalQuizQuestions,
    isLocalV12Package,
  },
  "@/app/app/api/book/_lib/repo": {
    getUserQuizState,
    listRecentQuizAttempts,
    getUserSettingsItem,
  },
  "@/app/app/api/book/_lib/quiz-session": {
    buildQuizClientSession,
    buildQuizStateFromAttempts,
  },
});

type Handler = (
  req: Request,
  ctx: { params: Promise<{ bookId: string; chapterNumber: string }> },
) => Promise<Response>;
let GET: Handler;

before(async () => {
  const routeModule = (await import("./route")) as { GET?: Handler };
  assert.equal(typeof routeModule.GET, "function", "the quiz route exports GET");
  GET = routeModule.GET as Handler;
});

after(() => harness.restore());

const ALL_SPIES = [
  ensureUserBookStarted,
  applyStartDeviceCookie,
  assertReadOnlyBookAccess,
  getUserAccessibleQuiz,
  getUserQuizState,
  listRecentQuizAttempts,
  getUserSettingsItem,
];

beforeEach(() => {
  guards.reset();
  accessError = null;
  for (const spy of ALL_SPIES) spy.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

async function get(query = "", chapterNumber = "3"): Promise<Response> {
  const url = `https://app.chapterflow.ca/app/api/book/books/${BOOK}/chapters/${chapterNumber}/quiz${query}`;
  return GET(new Request(url, { method: "GET", headers: { authorization: `Bearer ${FAKE_JWT}` } }), {
    params: Promise.resolve({ bookId: BOOK, chapterNumber }),
  });
}

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const body = (await response.json()) as { error?: { code?: string } };
  assert.equal(response.status, status, `expected ${status} ${code}, got ${response.status} ${JSON.stringify(body)}`);
  assert.equal(body.error?.code, code, `expected error code ${code}`);
}

// ── Target N ──────────────────────────────────────────────────────────────────

test("prefetch=1 never calls ensureUserBookStarted and serves the default-mode body", async () => {
  const defaultResponse = await get();
  assert.equal(defaultResponse.status, 200, "the default read succeeds");
  const defaultBody = await defaultResponse.json();
  assert.equal(ensureUserBookStarted.calls.length, 1, "the default read starts/touches the book");

  for (const value of ["1", "true"]) {
    for (const spy of ALL_SPIES) spy.calls.length = 0;
    const response = await get(`?prefetch=${value}`);
    assert.equal(response.status, 200, `prefetch=${value} succeeds`);
    assert.equal(
      ensureUserBookStarted.calls.length,
      0,
      `prefetch=${value} must not call ensureUserBookStarted (no cursor, slot, points or referral write)`,
    );
    assert.equal(applyStartDeviceCookie.calls.length, 0, `prefetch=${value} sets no device cookie`);
    assert.equal(response.headers.get("set-cookie"), null, `prefetch=${value} response carries no Set-Cookie`);
    assert.deepEqual(
      assertReadOnlyBookAccess.calls.map(([args]) => args),
      [{ tableName: TABLE, userId: USER, bookId: BOOK, chapterNumber: 3 }],
      "prefetch asks the read-only access check for exactly this account, book and chapter",
    );
    assert.equal(getUserAccessibleQuiz.calls.length, 1, "prefetch reads the quiz through the same content seam");
    assert.equal(getUserQuizState.calls.length, 1, "prefetch reads the same quiz state");
    assert.equal(listRecentQuizAttempts.calls.length, 1, "prefetch reads the same attempt history");
    assert.deepEqual(await response.json(), defaultBody, `prefetch=${value} serves the default-mode body`);
    assert.equal(
      response.headers.get("cache-control"),
      DEFAULT_CACHE_CONTROL,
      `prefetch=${value} keeps the default Cache-Control`,
    );
  }
  assert.equal(defaultResponse.headers.get("cache-control"), DEFAULT_CACHE_CONTROL, "default Cache-Control");
});

test("prefetch refusals from the read-only access check map to their envelope and read no content", async () => {
  for (const [status, code] of [
    [404, "book_not_found"],
    [403, "book_not_started"],
    [403, "book_not_unlocked"],
    [403, "chapter_locked"],
  ] as const) {
    for (const spy of ALL_SPIES) spy.calls.length = 0;
    accessError = new BookApiError(status, code, "refused");
    await expectError(await get("?prefetch=1"), status, code);
    assert.equal(ensureUserBookStarted.calls.length, 0, `${code}: no book start`);
    assert.equal(getUserAccessibleQuiz.calls.length, 0, `${code}: no content read after a refusal`);
    assert.equal(getUserQuizState.calls.length, 0, `${code}: no quiz-state read after a refusal`);
  }
});

// ── Target P ──────────────────────────────────────────────────────────────────

test("without prefetch the route calls ensureUserBookStarted with interactionChapterNumber; prefetch=bogus → 400 invalid_input", async () => {
  for (const query of ["", "?prefetch=0", "?prefetch=false"]) {
    for (const spy of ALL_SPIES) spy.calls.length = 0;
    const response = await get(query);
    assert.equal(response.status, 200, `default mode (${query || "no query"}) succeeds`);
    assert.equal(ensureUserBookStarted.calls.length, 1, `default mode (${query || "no query"}) starts the book`);
    const args = ensureUserBookStarted.calls[0]?.[0] as Record<string, unknown>;
    assert.equal(args.interactionChapterNumber, 3, "the interaction chapter reaches ensureUserBookStarted");
    assert.equal(args.bookId, BOOK);
    assert.equal(args.tableName, TABLE);
    assert.equal(args.contentBucket, BUCKET);
    assert.equal((args.user as { sub?: string }).sub, USER);
    assert.equal(assertReadOnlyBookAccess.calls.length, 0, "the default mode does not take the prefetch path");
    assert.equal(applyStartDeviceCookie.calls.length, 1, "the default mode may set the device cookie");
    assert.ok(
      (response.headers.get("set-cookie") ?? "").includes("cf_device_id=device-1"),
      "the default mode keeps the device cookie ensureUserBookStarted issued",
    );
    assert.equal(response.headers.get("cache-control"), DEFAULT_CACHE_CONTROL, "default Cache-Control");
  }

  for (const bogus of ["bogus", "TRUE", "", "2"]) {
    for (const spy of ALL_SPIES) spy.calls.length = 0;
    await expectError(await get(`?prefetch=${bogus}`), 400, "invalid_input");
    assert.equal(ensureUserBookStarted.calls.length, 0, `prefetch=${bogus}: no recording read`);
    assert.equal(assertReadOnlyBookAccess.calls.length, 0, `prefetch=${bogus}: no access read`);
    assert.equal(getUserAccessibleQuiz.calls.length, 0, `prefetch=${bogus}: no content read`);
  }
  // Repeated values are ambiguous, never a silent fallback.
  await expectError(await get("?prefetch=1&prefetch=0"), 400, "invalid_input");
  assert.equal(guards.requireActiveBookUser.calls.length > 0, true, "the account guard runs");
});
