/**
 * `GET /book/users/{userId}/profile` seams (W1-BE-PROFILE-PREFS stage 3,
 * backend half of CL-115; the CL-005 toggles it honours).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   E  hidden streak and books-finished are null unless the owner opted in
 *   F  stranger / ended pair / deleted target → identical 404; blocked → 403
 *   G  viewing a profile performs no writes: every write helper of every repo
 *      the route touches — including the create-on-read `getOrCreateStreak` and
 *      `getOrCreateTier` — is a THROWING spy, so a write fails the request
 *   H  booksFinished equals the progress summary booksCompleted: the REAL
 *      `summarizeProgress` (loaded from progress-repo under a fake DynamoDB that
 *      refuses every command) runs on the same rows and pinned counts
 * Invariants 13-21. Decisions are pinned in `_lib/public-profile-core.test.ts`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { BLOCK_REFUSAL_MESSAGE } from "@/app/app/api/book/_lib/safety-core";
import type { BookUserProgress } from "@/app/app/api/book/_lib/types";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const viewer = { sub: "user-1", email: "user-1@test" };
const guards = guardStub(viewer);

const TABLE = "book-table-test";
const BUCKET = "book-content-test";

// ─── In-memory stored state (read by the read-only stubs) ───────────────────

type StoredProfile = { profile: Record<string, unknown>; createdAt: string };

let blocks = new Set<string>(); // "blocker->blocked"
let activePairs = new Map<string, string>(); // userId -> partnerId
let accountStatuses = new Map<string, "active" | "deactivated" | "deleted">();
let profiles = new Map<string, StoredProfile>();
let settings = new Map<string, Record<string, unknown>>();
let streaks = new Map<string, { currentStreak: number }>();
let tiers = new Map<string, string>();
let badgeAwards = new Map<string, number>();
let progressRows = new Map<string, BookUserProgress[]>();
let pinnedCounts = new Map<string, number>();

// ─── Read stubs (spies so the parsed target id can be asserted) ─────────────

const isBlockedEitherWay = makeSpy(async (_t: string, a: string, b: string) => {
  if (!a || !b || a === b) return false;
  return blocks.has(`${a}->${b}`) || blocks.has(`${b}->${a}`);
});
const getUserActivePair = makeSpy(async (_t: string, userId: string) => {
  const partnerId = activePairs.get(userId);
  return partnerId
    ? { userId, partnerId, pairedAt: "2026-01-01T00:00:00.000Z", status: "active" as const }
    : null;
});
const getAccountStatus = makeSpy(async (_t: string, userId: string) => {
  const status = accountStatuses.get(userId);
  return status ? { userId, status, statusChangedAt: "2026-01-01T00:00:00.000Z" } : null;
});
const getUserProfileItem = makeSpy(async (_t: string, userId: string) => {
  const stored = profiles.get(userId);
  return stored
    ? { userId, profile: stored.profile, createdAt: stored.createdAt, updatedAt: stored.createdAt }
    : null;
});
const getUserSettingsItem = makeSpy(async (_t: string, userId: string) => {
  const stored = settings.get(userId);
  return stored ? { userId, settings: stored, createdAt: "", updatedAt: "" } : null;
});
const readStreakSnapshot = makeSpy(async (_t: string, userId: string) => {
  const stored = streaks.get(userId);
  return stored ? { userId, ...stored } : null;
});
// Mirrors tier-repo getCurrentTierName: "reader" when the user has no tier row.
const getCurrentTierName = makeSpy(async (_t: string, userId: string) => tiers.get(userId) ?? "reader");
const listBadgeAwards = makeSpy(async (_t: string, userId: string) =>
  Array.from({ length: badgeAwards.get(userId) ?? 0 }, (_, i) => ({
    userId,
    badgeId: `badge-${i}`,
    earnedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }))
);
const listAllUserProgress = makeSpy(async (_t: string, userId: string) => progressRows.get(userId) ?? []);
const readPinnedChapterCounts = makeSpy(
  async (params: { contentBucket: string; entries: Array<{ bookId: string; manifestKey: string }> }) => {
    const counts = new Map<string, number>();
    for (const entry of params.entries) {
      const count = pinnedCounts.get(entry.manifestKey);
      if (count !== undefined) counts.set(entry.bookId, count);
    }
    return counts;
  }
);

// ─── Write helpers: every one throws (target G) ─────────────────────────────

function throwingSpy(name: string) {
  return makeSpy(async (..._args: unknown[]): Promise<never> => {
    throw new Error(`write helper ${name} must never run on a profile view`);
  });
}
const writeSpies = {
  getOrCreateStreak: throwingSpy("getOrCreateStreak"),
  recordStreakActivity: throwingSpy("recordStreakActivity"),
  purchaseStreakShield: throwingSpy("purchaseStreakShield"),
  getOrCreateTier: throwingSpy("getOrCreateTier"),
  updateTierOnLoopComplete: throwingSpy("updateTierOnLoopComplete"),
  putUserProfileItem: throwingSpy("putUserProfileItem"),
  putUserSettingsItem: throwingSpy("putUserSettingsItem"),
  updateUserSettingsItem: throwingSpy("updateUserSettingsItem"),
  setAccountStatus: throwingSpy("setAccountStatus"),
  putBadgeAward: throwingSpy("putBadgeAward"),
  deletePair: throwingSpy("deletePair"),
  acceptPairInvite: throwingSpy("acceptPairInvite"),
  placeBlock: throwingSpy("placeBlock"),
  removeBlock: throwingSpy("removeBlock"),
};

/** Any DynamoDB command from a real module loaded under this harness is refused. */
const ddbSend = makeSpy(async (command: unknown): Promise<never> => {
  throw new Error(`unexpected DynamoDB command ${(command as { constructor?: { name?: string } })?.constructor?.name}`);
});

/** Filled in before() with progress-repo's REAL summarizer (target H). */
const progressRepoStub: Record<string, unknown> = { listAllUserProgress };

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": {
    getBookTableName: async () => TABLE,
    getBookContentBucket: async () => BUCKET,
  },
  "./env": { getBookTableName: async () => TABLE, getBookContentBucket: async () => BUCKET },
  "@/app/app/api/_lib/aws": { ddbDoc: { send: ddbSend } },
  "@/app/app/api/book/_lib/block-repo": {
    isBlockedEitherWay,
    placeBlock: writeSpies.placeBlock,
    removeBlock: writeSpies.removeBlock,
  },
  "@/app/app/api/book/_lib/pair-repo": {
    getUserActivePair,
    deletePair: writeSpies.deletePair,
    acceptPairInvite: writeSpies.acceptPairInvite,
  },
  "@/app/app/api/book/_lib/account-repo": {
    getAccountStatus,
    setAccountStatus: writeSpies.setAccountStatus,
  },
  "@/app/app/api/book/_lib/user-profile-repo": {
    getUserProfileItem,
    putUserProfileItem: writeSpies.putUserProfileItem,
  },
  "@/app/app/api/book/_lib/user-settings-repo": {
    getUserSettingsItem,
    putUserSettingsItem: writeSpies.putUserSettingsItem,
    updateUserSettingsItem: writeSpies.updateUserSettingsItem,
  },
  "@/app/app/api/book/_lib/streak-repo": {
    readStreakSnapshot,
    getOrCreateStreak: writeSpies.getOrCreateStreak,
    recordStreakActivity: writeSpies.recordStreakActivity,
    purchaseStreakShield: writeSpies.purchaseStreakShield,
  },
  "@/app/app/api/book/_lib/tier-repo": {
    getCurrentTierName,
    getOrCreateTier: writeSpies.getOrCreateTier,
    updateTierOnLoopComplete: writeSpies.updateTierOnLoopComplete,
  },
  "@/app/app/api/book/_lib/book-metrics-repo": {
    listBadgeAwards,
    putBadgeAward: writeSpies.putBadgeAward,
  },
  "@/app/app/api/book/_lib/progress-repo": progressRepoStub,
  "@/app/app/api/book/_lib/content-service": { readPinnedChapterCounts },
});

type Summarize = typeof import("../../../_lib/progress-repo").summarizeProgress;
let summarizeProgress: Summarize;
let GET: typeof import("./route").GET;

before(async () => {
  // A relative specifier, so the harness's "@/…/progress-repo" stub does not
  // intercept it: this is the real module /me/progress calls.
  ({ summarizeProgress } = await import("../../../_lib/progress-repo"));
  progressRepoStub.summarizeProgress = summarizeProgress;
  ({ GET } = await import("./route"));
});

after(() => harness.restore());

const readSpies = [
  isBlockedEitherWay,
  getUserActivePair,
  getAccountStatus,
  getUserProfileItem,
  getUserSettingsItem,
  readStreakSnapshot,
  getCurrentTierName,
  listBadgeAwards,
  listAllUserProgress,
  readPinnedChapterCounts,
];

function storedProfile(displayName: string | null): StoredProfile {
  return {
    profile: {
      ...(displayName === null ? {} : { displayName }),
      email: "private@example.test",
      name: "Private Legal Name",
      avatarDataUrl: "data:image/png;base64,SECRET",
      location: { countryCode: "CA", region: "ON", city: "Toronto" },
      claims: { sub: "user-2", "cognito:username": "private-login" },
      termsAcceptedAt: "2026-06-12T09:00:00.000Z",
      termsVersion: "2026-06-10",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function progressRow(
  bookId: string,
  completedChapters: number[],
  currentChapterNumber: number
): BookUserProgress {
  return {
    userId: "user-2",
    bookId,
    pinnedBookVersion: 1,
    manifestKey: `books/${bookId}/v1/manifest.json`,
    contentPrefix: `books/${bookId}/v1`,
    currentChapterNumber,
    unlockedThroughChapterNumber: currentChapterNumber,
    completedChapters,
    bestScoreByChapter: {},
    lastOpenedAt: "2026-09-01T00:00:00.000Z",
    lastActiveAt: "2026-09-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  } as BookUserProgress;
}

beforeEach(() => {
  guards.reset();
  viewer.sub = "user-1";
  blocks = new Set();
  // user-1 and user-2 are actively paired (both sides, as acceptPairInvite writes).
  activePairs = new Map([
    ["user-1", "user-2"],
    ["user-2", "user-1"],
  ]);
  accountStatuses = new Map();
  profiles = new Map([
    ["user-1", storedProfile("Viewer One")],
    ["user-2", storedProfile("Synthetic Partner")],
    ["user-3", storedProfile("Stranger Three")],
  ]);
  settings = new Map();
  streaks = new Map([
    ["user-1", { currentStreak: 5 }],
    ["user-2", { currentStreak: 12 }],
  ]);
  tiers = new Map([["user-2", "analyst"]]);
  badgeAwards = new Map([["user-2", 3]]);
  progressRows = new Map();
  pinnedCounts = new Map();
  for (const spy of [...readSpies, ...Object.values(writeSpies), ddbSend]) spy.calls.length = 0;
});

const TRACE = "Root=1-synthetic-trace";

function profileGet(userId: string): Promise<Response> {
  const req = new Request(
    `https://app.chapterflow.ca/app/api/book/users/${encodeURIComponent(userId)}/profile`,
    { headers: { authorization: "Bearer x", "x-amzn-trace-id": TRACE } }
  );
  return GET(req, { params: Promise.resolve({ userId }) });
}

type ProfileBody = { profile: Record<string, unknown> };
type ErrorBody = { error: { code: string; message: string; requestId: string; details?: unknown } };

function assertNoWrites(): void {
  for (const [name, spy] of Object.entries(writeSpies)) {
    assert.equal(spy.calls.length, 0, `${name} must not be called`);
  }
  assert.equal(ddbSend.calls.length, 0, "no DynamoDB command may be sent");
}

// ─── Seams: guard, parsed id, envelope ──────────────────────────────────────

test("the guard runs first and the parsed target id reaches every read", async () => {
  const res = await profileGet("user-2");
  assert.equal(res.status, 200);
  assert.equal(guards.requireActiveBookUser.calls.length, 1);
  assert.deepEqual(isBlockedEitherWay.calls[0], [TABLE, "user-1", "user-2"]);
  assert.deepEqual(getUserActivePair.calls[0], [TABLE, "user-1"]);
  for (const spy of [getAccountStatus, getUserProfileItem, getUserSettingsItem, getCurrentTierName, listBadgeAwards]) {
    assert.deepEqual(spy.calls[0], [TABLE, "user-2"]);
  }
});

test("a guard refusal maps to its envelope and reads nothing", async () => {
  guards.setError(new BookApiError(401, "unauthenticated", "Authentication is required."));
  const res = await profileGet("user-2");
  assert.equal(res.status, 401);
  const body = (await res.json()) as ErrorBody;
  assert.equal(body.error.code, "unauthenticated");
  for (const spy of readSpies) assert.equal(spy.calls.length, 0);
});

test("an empty or over-long userId is 400 invalid_user_id and reads nothing", async () => {
  for (const bad of ["", "   ", "x".repeat(201)]) {
    const res = await profileGet(bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, "invalid_user_id");
  }
  for (const spy of readSpies) assert.equal(spy.calls.length, 0);
});

// ─── Access (target F, invariants 13-15) ────────────────────────────────────

test("the active partner gets the privacy-filtered profile", async () => {
  const res = await profileGet("user-2");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    profile: {
      userId: "user-2",
      displayName: "Synthetic Partner",
      avatarUrl: null,
      avatarEmoji: null,
      tier: "analyst",
      currentStreak: null,
      booksFinished: null,
      equippedFrame: null,
      equippedTheme: null,
      badgeCount: 3,
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
  });
});

test("viewer = target gets the same view a partner would get", async () => {
  settings.set("user-2", { privacy: { publicProfile: { showStreak: true, showBooksFinished: false } } });
  const asPartner = (await (await profileGet("user-2")).json()) as ProfileBody;
  viewer.sub = "user-2";
  // Self needs no pair: drop it to prove the self branch does not rely on one.
  activePairs = new Map();
  const selfRes = await profileGet("user-2");
  assert.equal(selfRes.status, 200);
  assert.deepEqual(await selfRes.json(), asPartner);
  assert.equal(asPartner.profile.currentStreak, 12);
});

test("blocked either way returns 403 blocked", async () => {
  for (const direction of ["user-1->user-2", "user-2->user-1"]) {
    blocks = new Set([direction]);
    for (const spy of readSpies) spy.calls.length = 0;
    const res = await profileGet("user-2");
    assert.equal(res.status, 403, direction);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, "blocked");
    assert.equal(body.error.message, BLOCK_REFUSAL_MESSAGE);
    assert.equal(body.error.details, undefined);
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.equal(JSON.stringify(body).includes("Synthetic Partner"), false);
    // Nothing past the access decision is read.
    for (const spy of [getUserSettingsItem, getCurrentTierName, listBadgeAwards, readStreakSnapshot, listAllUserProgress]) {
      assert.equal(spy.calls.length, 0);
    }
  }
});

test("stranger and ended-pair viewers get 404 not_found with an identical body", async () => {
  const scenarios: Array<[string, () => void, string]> = [
    ["stranger", () => undefined, "user-3"],
    ["ended pair", () => { activePairs = new Map(); }, "user-2"],
    ["partner is someone else", () => { activePairs = new Map([["user-1", "user-3"]]); }, "user-2"],
    ["unknown id", () => undefined, "user-404"],
    ["target without a profile item", () => { profiles.delete("user-2"); }, "user-2"],
  ];
  const bodies: string[] = [];
  for (const [label, arrange, target] of scenarios) {
    beforeEachReset();
    arrange();
    const res = await profileGet(target);
    assert.equal(res.status, 404, label);
    const body = (await res.json()) as ErrorBody;
    assert.equal(body.error.code, "not_found", label);
    assert.equal(getUserSettingsItem.calls.length, 0, `${label}: settings read after refusal`);
    bodies.push(JSON.stringify(body));
  }
  for (const body of bodies) assert.equal(body, bodies[0]);
});

test("deleted target returns 404", async () => {
  const bodies: string[] = [];
  for (const status of ["deleted", "deactivated"] as const) {
    beforeEachReset();
    accountStatuses.set("user-2", status);
    const res = await profileGet("user-2");
    assert.equal(res.status, 404, status);
    bodies.push(JSON.stringify(await res.json()));
  }
  // Identical to the stranger body: no existence oracle.
  beforeEachReset();
  bodies.push(JSON.stringify(await (await profileGet("user-3")).json()));
  for (const body of bodies) assert.equal(body, bodies[0]);
  assert.equal((JSON.parse(bodies[0] ?? "{}") as ErrorBody).error.code, "not_found");
});

function beforeEachReset(): void {
  blocks = new Set();
  activePairs = new Map([
    ["user-1", "user-2"],
    ["user-2", "user-1"],
  ]);
  accountStatuses = new Map();
  profiles = new Map([
    ["user-1", storedProfile("Viewer One")],
    ["user-2", storedProfile("Synthetic Partner")],
    ["user-3", storedProfile("Stranger Three")],
  ]);
  for (const spy of readSpies) spy.calls.length = 0;
}

// ─── Privacy gating (target E, invariant 16) ────────────────────────────────

test("hidden streak and books-finished are null unless the owner opted in", async () => {
  progressRows.set("user-2", [progressRow("book-a", [1, 2], 3)]);
  pinnedCounts.set("books/book-a/v1/manifest.json", 2);

  // Absent settings mean hidden, and the hidden numbers are not even read.
  let body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.currentStreak, null);
  assert.equal(body.profile.booksFinished, null);
  assert.equal(readStreakSnapshot.calls.length, 0);
  assert.equal(listAllUserProgress.calls.length, 0);

  // A malformed toggle is not an opt-in.
  settings.set("user-2", { privacy: { publicProfile: { showStreak: "true", showBooksFinished: 1 } } });
  body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.currentStreak, null);
  assert.equal(body.profile.booksFinished, null);

  settings.set("user-2", { privacy: { publicProfile: { showStreak: true, showBooksFinished: false } } });
  body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.currentStreak, 12);
  assert.equal(body.profile.booksFinished, null);

  settings.set("user-2", { privacy: { publicProfile: { showStreak: false, showBooksFinished: true } } });
  body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.currentStreak, null);
  assert.equal(body.profile.booksFinished, 1);
});

test("a shown streak with no stored streak row is null, not zero", async () => {
  settings.set("user-2", { privacy: { publicProfile: { showStreak: true } } });
  streaks.delete("user-2");
  const body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.currentStreak, null);
  assert.deepEqual(readStreakSnapshot.calls[0], [TABLE, "user-2"]);
});

// ─── Books-finished parity (target H, invariant 17) ─────────────────────────

test("booksFinished equals the progress summary booksCompleted for the same rows", async () => {
  settings.set("user-2", { privacy: { publicProfile: { showBooksFinished: true } } });
  const rows = [
    // Sequentially finished 3/3: current moved past the last chapter. Completed.
    progressRow("book-seq", [1, 2, 3], 4),
    // Finished out of order 3/3, cursor past the end. Completed.
    progressRow("book-ooo", [3, 1, 2], 4),
    // 2 of 5 with the cursor on chapter 2: the old count-free heuristic
    // (current <= completed) calls it finished. Not completed.
    progressRow("book-partial", [1, 2], 2),
    // 4 chapters done but the pinned manifest could not be read: unknown, not
    // credited (isBookCompleted). A heuristic would credit it.
    progressRow("book-unread", [1, 2, 3, 4], 5),
    // Opened, nothing read.
    progressRow("book-opened", [], 1),
  ];
  progressRows.set("user-2", rows);
  pinnedCounts = new Map([
    ["books/book-seq/v1/manifest.json", 3],
    ["books/book-ooo/v1/manifest.json", 3],
    ["books/book-partial/v1/manifest.json", 5],
    ["books/book-opened/v1/manifest.json", 4],
  ]);

  const body = (await (await profileGet("user-2")).json()) as ProfileBody;

  const counts = new Map<string, number>([
    ["book-seq", 3],
    ["book-ooo", 3],
    ["book-partial", 5],
    ["book-opened", 4],
  ]);
  const expected = summarizeProgress(rows, null, counts).booksCompleted;
  assert.equal(expected, 2);
  // The rows are chosen so the count-free heuristics disagree with the rule:
  // "cursor within completed" credits 1 book, "any chapter completed" credits 4.
  assert.equal(
    rows.filter((row) => row.completedChapters.length > 0 && row.currentChapterNumber <= row.completedChapters.length).length,
    1
  );
  assert.equal(rows.filter((row) => row.completedChapters.length > 0).length, 4);
  assert.equal(body.profile.booksFinished, expected);
  // Same inputs as GET /book/me/progress: the target's rows and their pinned manifests.
  assert.deepEqual(listAllUserProgress.calls[0], [TABLE, "user-2"]);
  assert.deepEqual(readPinnedChapterCounts.calls[0]?.[0], {
    contentBucket: BUCKET,
    entries: rows.map((row) => ({ bookId: row.bookId, manifestKey: row.manifestKey })),
  });
});

// ─── Tier and badges (invariant 18) ─────────────────────────────────────────

test("tier is the stored tier (reader without a row) and badgeCount the stored awards", async () => {
  let body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.tier, "analyst");
  assert.equal(body.profile.badgeCount, 3);

  tiers.delete("user-2");
  badgeAwards.delete("user-2");
  body = (await (await profileGet("user-2")).json()) as ProfileBody;
  assert.equal(body.profile.tier, "reader");
  assert.equal(body.profile.badgeCount, 0);
});

// ─── Allowlist (invariant 19) ───────────────────────────────────────────────

test("the response never contains private profile fields", async () => {
  settings.set("user-2", { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } });
  const res = await profileGet("user-2");
  const text = await res.text();
  const body = JSON.parse(text) as ProfileBody;
  assert.deepEqual(Object.keys(body), ["profile"]);
  assert.deepEqual(Object.keys(body.profile).sort(), [
    "avatarEmoji",
    "avatarUrl",
    "badgeCount",
    "booksFinished",
    "currentStreak",
    "displayName",
    "equippedFrame",
    "equippedTheme",
    "joinedAt",
    "tier",
    "userId",
  ]);
  for (const secret of [
    "private@example.test",
    "Private Legal Name",
    "SECRET",
    "Toronto",
    "private-login",
    "termsAcceptedAt",
    "publicProfile",
  ]) {
    assert.equal(text.includes(secret), false, `response leaks ${secret}`);
  }
});

// ─── No writes (target G, invariant 20) ─────────────────────────────────────

test("viewing a profile performs no writes", async () => {
  // Every branch that reads the most: both toggles on, partner view and self view,
  // for users with and without streak / tier rows.
  settings.set("user-2", { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } });
  settings.set("user-1", { privacy: { publicProfile: { showStreak: true, showBooksFinished: true } } });
  progressRows.set("user-2", [progressRow("book-a", [1], 2)]);
  let res = await profileGet("user-2");
  assert.equal(res.status, 200);

  streaks.delete("user-2");
  tiers.delete("user-2");
  res = await profileGet("user-2");
  assert.equal(res.status, 200);

  viewer.sub = "user-1";
  res = await profileGet("user-1");
  assert.equal(res.status, 200);

  // Refusals write nothing either.
  assert.equal((await profileGet("user-3")).status, 404);
  blocks = new Set(["user-2->user-1"]);
  assert.equal((await profileGet("user-2")).status, 403);

  assertNoWrites();
});

// ─── Caching (invariant 21) ─────────────────────────────────────────────────

test("the response is private and never shared-cacheable", async () => {
  const ok = await profileGet("user-2");
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
  for (const target of ["user-3"]) {
    const refused = await profileGet(target);
    assert.equal(refused.status, 404);
    assert.equal(/\bpublic\b/i.test(refused.headers.get("cache-control") ?? ""), false);
  }
});
