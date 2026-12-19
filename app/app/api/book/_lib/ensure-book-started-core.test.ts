// Regression coverage for A10: the first-book-start progress-init path must NOT throw
// a 500 progress_init_failed when the post-create re-read of a just-written BOOK_PROGRESS
// row comes back null (DynamoDB read-after-write under an eventually-consistent read, or
// a concurrent create that swallowed ConditionalCheckFailed).
//
// ensure-book-started.ts imports `server-only` + the AWS client at module load and can't
// be imported under `tsx --test`, so we exercise the pure resolveSeededProgress seam the
// route delegates to. BEFORE the fix the caller did `progress = readBack` then
// `if (!progress) throw BookApiError(500, "progress_init_failed")`; AFTER it does
// `progress = resolveSeededProgress(readBack, seed)`, which is total (never null).

import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  decideReadOnlyBookAccess,
  parsePrefetchMode,
  resolveSeededProgress,
  type ReadOnlyBookAccessInput,
} from "./ensure-book-started-core";
import { BookApiError } from "./errors";
import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";
import type { BookUserProgress } from "./types";

function makeSeed(overrides: Partial<BookUserProgress> = {}): BookUserProgress {
  return {
    userId: "user-1",
    bookId: "atomic-habits",
    pinnedBookVersion: 3,
    contentPrefix: "book-content/books/atomic-habits/v000003/",
    manifestKey: "book-content/books/atomic-habits/v000003/manifest.json",
    currentChapterNumber: 1,
    unlockedThroughChapterNumber: 1,
    completedChapters: [],
    bestScoreByChapter: {},
    lastOpenedAt: "2026-06-24T00:00:00.000Z",
    lastActiveAt: "2026-06-24T00:00:00.000Z",
    streakDays: 0,
    updatedAt: "2026-06-24T00:00:00.000Z",
    createdAt: "2026-06-24T00:00:00.000Z",
    ...overrides,
  };
}

test("A10: a null post-create re-read falls back to the seed (no progress_init_failed 500)", () => {
  const seed = makeSeed();
  // Simulates the eventually-consistent GetCommand missing the row we just wrote.
  const resolved = resolveSeededProgress(null, seed);
  assert.ok(resolved, "must return a non-null progress row instead of throwing 500");
  assert.equal(resolved, seed);
  assert.equal(resolved.bookId, "atomic-habits");
  assert.equal(resolved.currentChapterNumber, 1);
});

test("A10: the authoritative read-back row is preferred over the seed when present", () => {
  const seed = makeSeed();
  // A concurrent writer created the row and it already carries real progress; the
  // strongly-consistent read surfaces it. We must use the stored row, not the bare seed.
  const readBack = makeSeed({
    currentChapterNumber: 4,
    unlockedThroughChapterNumber: 4,
    completedChapters: [1, 2, 3],
    progressRev: 3,
  });
  const resolved = resolveSeededProgress(readBack, seed);
  assert.equal(resolved, readBack);
  assert.equal(resolved.currentChapterNumber, 4);
  assert.deepEqual(resolved.completedChapters, [1, 2, 3]);
});

test("A10: resolveSeededProgress is total — never returns null/undefined for any read result", () => {
  const seed = makeSeed();
  for (const readBack of [null, makeSeed({ currentChapterNumber: 2 })] as const) {
    const resolved = resolveSeededProgress(readBack, seed);
    assert.notEqual(resolved, null);
    assert.notEqual(resolved, undefined);
  }
});

// ── W1-BE-NOTEBOOK (CR2-unaudited-surfaces-and-residual-contract-05) ─────────
//
// Red-team target O: the read-only access decision behind chapter/quiz
// `?prefetch=1`. It grants content only where the default mode would grant it
// WITHOUT writing: an unpublished book, a book the account never started, a
// FREE-plan book outside the account's unlocked set, and a chapter beyond the
// unlock are refused, and nothing here can reserve a slot or answer 402.
//
// Every `assert.ok` carries a message: a message-less failing `assert.ok`
// hangs `tsx --test`.

function accessInput(overrides: Partial<ReadOnlyBookAccessInput> = {}): ReadOnlyBookAccessInput {
  return {
    bookId: "atomic-habits",
    chapterNumber: 3,
    catalog: { status: "PUBLISHED", currentPublishedVersion: 3 },
    versionExists: true,
    entitlement: { plan: "FREE", unlockedBookIds: ["atomic-habits"] },
    progress: { unlockedThroughChapterNumber: 4 },
    ...overrides,
  };
}

test("read-only access: no progress → book_not_started; FREE plan and book not unlocked → book_not_unlocked; unpublished → book_not_found; granted cases return without a write", () => {
  // Granted: a started, unlocked book at or below the unlock.
  assert.deepEqual(decideReadOnlyBookAccess(accessInput()), { kind: "granted" });
  assert.deepEqual(
    decideReadOnlyBookAccess(accessInput({ chapterNumber: 4 })),
    { kind: "granted" },
    "the last unlocked chapter is readable",
  );
  // PRO plan: the entitlement does not list the book, and the default mode
  // would not reserve for a PRO account either, so prefetch grants it.
  assert.deepEqual(
    decideReadOnlyBookAccess(accessInput({ entitlement: { plan: "PRO", unlockedBookIds: [] } })),
    { kind: "granted" },
    "a PRO account with a started book is granted without a reservation",
  );

  const refused = (input: ReadOnlyBookAccessInput) => {
    const decision = decideReadOnlyBookAccess(input);
    assert.equal(decision.kind, "refused", `expected a refusal for ${JSON.stringify(input)}`);
    return decision.kind === "refused" ? { status: decision.status, code: decision.code } : null;
  };

  // Unpublished (missing catalog row, non-PUBLISHED status, or no published version).
  assert.deepEqual(refused(accessInput({ catalog: null })), { status: 404, code: "book_not_found" });
  assert.deepEqual(
    refused(accessInput({ catalog: { status: "DRAFT", currentPublishedVersion: 3 } })),
    { status: 404, code: "book_not_found" },
  );
  assert.deepEqual(
    refused(accessInput({ catalog: { status: "PUBLISHED", currentPublishedVersion: null } })),
    { status: 404, code: "book_not_found" },
  );
  // A published pointer to a missing version: the default mode answers 404 too.
  assert.deepEqual(refused(accessInput({ versionExists: false })), {
    status: 404,
    code: "book_version_not_found",
  });
  // Never started: the default mode would create the progress row (a write).
  assert.deepEqual(refused(accessInput({ progress: null })), { status: 403, code: "book_not_started" });
  // FREE plan, book not in the unlocked set: the default mode would reserve a slot.
  assert.deepEqual(
    refused(accessInput({ entitlement: { plan: "FREE", unlockedBookIds: ["other-book"] } })),
    { status: 403, code: "book_not_unlocked" },
  );
  // No entitlement row at all is the FREE default with nothing unlocked.
  assert.deepEqual(refused(accessInput({ entitlement: null })), { status: 403, code: "book_not_unlocked" });
  // Beyond the unlock.
  assert.deepEqual(refused(accessInput({ chapterNumber: 5 })), { status: 403, code: "chapter_locked" });
});

test("read-only access never answers 402 and never asks for a reservation", () => {
  const cases: ReadOnlyBookAccessInput[] = [];
  for (const catalog of [null, { status: "PUBLISHED", currentPublishedVersion: 3 }]) {
    for (const entitlement of [
      null,
      { plan: "FREE" as const, unlockedBookIds: [] },
      { plan: "FREE" as const, unlockedBookIds: ["atomic-habits"] },
      { plan: "PRO" as const, unlockedBookIds: [] },
    ]) {
      for (const progress of [null, { unlockedThroughChapterNumber: 1 }, { unlockedThroughChapterNumber: 9 }]) {
        cases.push(accessInput({ catalog, entitlement, progress }));
      }
    }
  }
  for (const input of cases) {
    const decision = decideReadOnlyBookAccess(input);
    assert.deepEqual(
      Object.keys(decision).sort(),
      decision.kind === "granted" ? ["kind"] : ["code", "kind", "message", "status"],
      "a decision carries nothing a caller could act on as a reservation",
    );
    if (decision.kind === "refused") {
      assert.notEqual(decision.status, 402, `never 402 (${JSON.stringify(input)})`);
      assert.ok(
        ["book_not_found", "book_version_not_found", "book_not_started", "book_not_unlocked", "chapter_locked"].includes(
          decision.code,
        ),
        `unexpected refusal code ${decision.code}`,
      );
    }
  }
});

test("prefetch values: 1/true select prefetch; absent, 0 and false the default; anything else is 400 invalid_input", () => {
  assert.equal(parsePrefetchMode([]), false);
  assert.equal(parsePrefetchMode(["0"]), false);
  assert.equal(parsePrefetchMode(["false"]), false);
  assert.equal(parsePrefetchMode(["1"]), true);
  assert.equal(parsePrefetchMode(["true"]), true);
  for (const bad of [["bogus"], [""], ["TRUE"], ["yes"], ["2"], ["1", "1"], ["1", "0"]]) {
    assert.throws(
      () => parsePrefetchMode(bad),
      (error: unknown) =>
        error instanceof BookApiError && error.status === 400 && error.code === "invalid_input",
      `prefetch=${JSON.stringify(bad)} must answer 400 invalid_input, never fall back to a recording read`,
    );
  }
});

// The thin reader in ensure-book-started.ts (`assertReadOnlyBookAccess`) is
// loaded through the route harness (it imports `server-only` and the AWS repo
// layer) with every repo, risk, points and referral seam stubbed. Every write
// seam throws, so a reader that wrote anything would fail these tests.

const readOnly = {
  catalog: { status: "PUBLISHED", currentPublishedVersion: 3, title: "Atomic Habits" } as Record<string, unknown> | null,
  version: { version: 3 } as Record<string, unknown> | null,
  entitlement: { plan: "FREE", unlockedBookIds: ["atomic-habits"] } as Record<string, unknown> | null,
  progress: makeSeed({ unlockedThroughChapterNumber: 4 }) as BookUserProgress | null,
};
const writeCalls: string[] = [];
const forbiddenWrite = (name: string) =>
  makeSpy(async (..._args: unknown[]) => {
    writeCalls.push(name);
    throw new Error(`read-only access must not call ${name}`);
  });
const readSpies = {
  getCatalogBook: makeSpy(async (_table: string, _bookId: string) => readOnly.catalog),
  getBookVersion: makeSpy(async (_table: string, _bookId: string, _version: number) => readOnly.version),
  getUserEntitlement: makeSpy(async (_table: string, _userId: string) => readOnly.entitlement),
  getUserProgress: makeSpy(async (_table: string, _userId: string, _bookId: string) => readOnly.progress),
};
const readerHarness = installRouteHarness({
  "@/app/app/api/book/_lib/repo": {
    ...readSpies,
    getUserBookState: forbiddenWrite("getUserBookState"),
    createProgressIfMissing: forbiddenWrite("createProgressIfMissing"),
    reserveBookEntitlement: forbiddenWrite("reserveBookEntitlement"),
    upsertUserProgress: forbiddenWrite("upsertUserProgress"),
  },
  "@/app/app/api/book/_lib/env": {
    getBookAnalyticsTableName: forbiddenWrite("getBookAnalyticsTableName"),
    getBookFreeSlotsDefault: forbiddenWrite("getBookFreeSlotsDefault"),
  },
  "@/app/app/api/book/_lib/analytics-repo": {
    analyticsTrackFlowPointsTransaction: forbiddenWrite("analyticsTrackFlowPointsTransaction"),
    analyticsTrackReferral: forbiddenWrite("analyticsTrackReferral"),
  },
  "@/app/app/api/book/_lib/abuse": {
    applyDeviceIdCookie: forbiddenWrite("applyDeviceIdCookie"),
    assertFreeUnlockAllowed: forbiddenWrite("assertFreeUnlockAllowed"),
    recordRiskSignals: forbiddenWrite("recordRiskSignals"),
  },
  "@/app/app/api/book/_lib/client-ip": { readClientIp: () => null },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints: forbiddenWrite("awardFlowPoints"),
    getUserReferralClaim: forbiddenWrite("getUserReferralClaim"),
    markReferralActivationBlocked: forbiddenWrite("markReferralActivationBlocked"),
    markReferralActivationRewarded: forbiddenWrite("markReferralActivationRewarded"),
  },
  "@/app/app/api/book/_lib/referral-fraud": { checkReferralFraud: forbiddenWrite("checkReferralFraud") },
  "@/app/app/api/book/_lib/referral-escalation": {
    checkReferralEscalation: forbiddenWrite("checkReferralEscalation"),
  },
  "@/app/app/api/book/_lib/storage": { readJsonFromS3: forbiddenWrite("readJsonFromS3") },
});

type AssertReadOnlyBookAccess = (params: {
  tableName: string;
  userId: string;
  bookId: string;
  chapterNumber: number;
}) => Promise<void>;
let readerModule: { assertReadOnlyBookAccess?: AssertReadOnlyBookAccess } | null = null;

// Loaded per test (not in a `before` hook) so a missing export fails only the
// reader tests, never the pure-core tests above.
async function loadReader(): Promise<AssertReadOnlyBookAccess> {
  readerModule ??= (await import("./ensure-book-started")) as { assertReadOnlyBookAccess?: AssertReadOnlyBookAccess };
  assert.equal(
    typeof readerModule.assertReadOnlyBookAccess,
    "function",
    "ensure-book-started exports assertReadOnlyBookAccess",
  );
  return readerModule.assertReadOnlyBookAccess as AssertReadOnlyBookAccess;
}

after(() => readerHarness.restore());

function resetReader(overrides: Partial<typeof readOnly> = {}) {
  readOnly.catalog = { status: "PUBLISHED", currentPublishedVersion: 3, title: "Atomic Habits" };
  readOnly.version = { version: 3 };
  readOnly.entitlement = { plan: "FREE", unlockedBookIds: ["atomic-habits"] };
  readOnly.progress = makeSeed({ unlockedThroughChapterNumber: 4 });
  Object.assign(readOnly, overrides);
  writeCalls.length = 0;
  for (const spy of Object.values(readSpies)) spy.calls.length = 0;
}

const READ_ARGS = { tableName: "book-table-test", userId: "user-1", bookId: "atomic-habits", chapterNumber: 3 };

test("assertReadOnlyBookAccess reads catalog, version, entitlement and progress, grants without any write", async () => {
  const assertReadOnlyBookAccess = await loadReader();
  resetReader();
  await assertReadOnlyBookAccess(READ_ARGS);
  assert.deepEqual(writeCalls, [], "a granted prefetch performs no write, reservation, award or referral step");
  assert.deepEqual(readSpies.getCatalogBook.calls, [["book-table-test", "atomic-habits"]]);
  assert.deepEqual(readSpies.getBookVersion.calls, [["book-table-test", "atomic-habits", 3]]);
  assert.deepEqual(readSpies.getUserEntitlement.calls, [["book-table-test", "user-1"]]);
  assert.deepEqual(readSpies.getUserProgress.calls, [["book-table-test", "user-1", "atomic-habits"]]);
});

test("assertReadOnlyBookAccess throws the decided refusal and never reserves, starts or pays", async () => {
  const assertReadOnlyBookAccess = await loadReader();
  const cases: Array<[Partial<typeof readOnly>, number, string]> = [
    [{ catalog: null }, 404, "book_not_found"],
    [{ catalog: { status: "ARCHIVED", currentPublishedVersion: 3 } }, 404, "book_not_found"],
    [{ version: null }, 404, "book_version_not_found"],
    [{ progress: null }, 403, "book_not_started"],
    [{ entitlement: { plan: "FREE", unlockedBookIds: [] } }, 403, "book_not_unlocked"],
    [{ entitlement: null }, 403, "book_not_unlocked"],
    [{ progress: makeSeed({ unlockedThroughChapterNumber: 2 }) }, 403, "chapter_locked"],
  ];
  for (const [overrides, status, code] of cases) {
    resetReader(overrides);
    await assert.rejects(
      () => assertReadOnlyBookAccess(READ_ARGS),
      (error: unknown) => error instanceof BookApiError && error.status === status && error.code === code,
      `expected ${status} ${code} for ${JSON.stringify(overrides)}`,
    );
    assert.deepEqual(writeCalls, [], `${code}: a refused prefetch performs no write`);
  }
  // An unpublished book never reads a version row.
  resetReader({ catalog: null });
  await assert.rejects(() => assertReadOnlyBookAccess(READ_ARGS), BookApiError);
  assert.equal(readSpies.getBookVersion.calls.length, 0, "no version read for an unpublished book");
});
