/**
 * Route seams for `PATCH /book/me/profile` (W1-BE-PROFILE-PREFS stage 4).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   K  bearer-only profile PATCH with onboardingCompleted does not stamp terms
 *   L  cookie-session onboarding completion still stamps termsAcceptedAt once
 *   M  profile PATCH never erases or overwrites conductAcceptedAt/termsAcceptedAt
 *   O  a reserved or objectionable display name returns 400 display_name_rejected
 *      and writes nothing; a normal name containing a blocked substring is accepted
 * Invariants 22, 23, 26 and 28. Decisions live in `_lib/terms-consent-core.ts`
 * and `_lib/display-name-core.ts` (+ their tests); here we pin the seams.
 *
 * The rejected names used here are reserved (staff-impersonation) tokens.
 * Objectionable tokens are exercised in display-name-core.test.ts through the
 * exported list, so no such word is written in a test name or literal.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  guardStub,
  installRouteHarness,
  makeSpy,
} from "@/tests/_lib/route-harness";
import { LEGAL_TERMS_VERSION } from "@/lib/legal-entity";

const guard = guardStub();

class StubAuthError extends Error {}

type ProfileItem = {
  userId: string;
  profile: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

let profileItem: ProfileItem | null = null;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

const getUserProfileItem = makeSpy(async (_table: string, _userId: string) => clone(profileItem));
const putUserProfileItem = makeSpy(
  async (
    _table: string,
    params: { userId: string; profile: Record<string, unknown>; createdAt?: string },
  ) => {
    const now = "2026-09-30T12:00:00.000Z";
    profileItem = {
      userId: params.userId,
      profile: clone(params.profile),
      createdAt: params.createdAt || now,
      updatedAt: now,
    };
    return clone(profileItem);
  },
);
// W8-BE-MAIN-SYNC: the PATCH saves through updateUserProfileItem (main #639).
// This stub reproduces its loop over the fake row: read, apply, then a write
// conditional on the updatedAt it read (a lost race re-reads and re-applies),
// writing through the putUserProfileItem spy so every write stays observable.
// concurrentWrite, when set, runs once between the first read and its write,
// as another device saving at the same moment would.
let concurrentWrite: (() => void) | null = null;
const updateUserProfileItem = makeSpy(
  async (
    table: string,
    userId: string,
    apply: (current: Record<string, unknown>) => Record<string, unknown> | null,
  ) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const read = clone(profileItem);
      const next = apply(clone(read?.profile ?? {}));
      if (next === null) return read;
      if (concurrentWrite) {
        const write = concurrentWrite;
        concurrentWrite = null;
        write();
      }
      if ((profileItem?.updatedAt ?? "") !== (read?.updatedAt ?? "")) continue;
      return putUserProfileItem(table, {
        userId,
        profile: next,
        ...(read?.createdAt ? { createdAt: read.createdAt } : {}),
      });
    }
    throw new BookApiError(
      409,
      "profile_write_conflict",
      "Your profile changed somewhere else at the same time. Please try again.",
    );
  },
);
const getUserSettingsItem = makeSpy(async () => null);
const awardFlowPoints = makeSpy(async () => ({ awarded: true, state: { points: 120 } }));

const envStub = {
  getBookTableName: async () => "book-table-test",
  getBookAnalyticsTableName: async () => null,
  getAppBaseUrl: async () => "https://app.chapterflow.ca",
};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guard.requireActiveBookUser,
  },
  "@/app/app/api/_lib/auth": { AuthError: StubAuthError },
  "@/app/app/api/book/_lib/env": envStub,
  "./env": envStub,
  "@/app/app/api/book/_lib/repo": {
    getUserProfileItem,
    putUserProfileItem,
    updateUserProfileItem,
    getUserSettingsItem,
  },
  "@/app/app/api/book/_lib/analytics-repo": {
    analyticsSetUserLocale: async () => undefined,
    analyticsTrackFlowPointsTransaction: async () => undefined,
    analyticsTrackOnboarding: async () => undefined,
    analyticsTrackReferral: async () => undefined,
  },
  "@/app/app/api/book/_lib/location": {
    resolveLocation: async () => null,
    inferLocationFromHeaders: () => null,
  },
  "@/app/app/api/book/_lib/identity": {
    resolveBookIdentity: (_user: unknown, profile: Record<string, unknown>) => ({
      displayName: typeof profile.displayName === "string" ? profile.displayName : null,
    }),
  },
  "@/app/app/api/book/_lib/abuse": {
    applyDeviceIdCookie: () => undefined,
    getOrCreateDeviceId: () => ({ deviceId: null, issued: false }),
    recordRiskSignals: async () => null,
  },
  "@/app/auth/_lib/auth-cookie": { getAuthCookieBase: () => ({ path: "/" }) },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints,
    createReferralClaimFromCode: async () => ({ created: false }),
  },
});

let PATCH: typeof import("./route").PATCH;

before(async () => {
  ({ PATCH } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  profileItem = null;
  getUserProfileItem.calls.length = 0;
  putUserProfileItem.calls.length = 0;
  updateUserProfileItem.calls.length = 0;
  concurrentWrite = null;
  awardFlowPoints.calls.length = 0;
});

after(() => {
  harness.restore();
});

const URL_PROFILE = "https://app.chapterflow.ca/app/api/book/me/profile";

function bearerOnly(body: unknown): Request {
  return new Request(URL_PROFILE, {
    method: "PATCH",
    headers: { authorization: "Bearer x", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function cookieSession(body: unknown): Request {
  return new Request(URL_PROFILE, {
    method: "PATCH",
    headers: {
      cookie: "id_token=x",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function seedProfile(profile: Record<string, unknown>): void {
  profileItem = {
    userId: "user-1",
    profile: clone(profile),
    createdAt: "2026-06-12T09:00:00.000Z",
    updatedAt: "2026-06-12T09:00:00.000Z",
  };
}

type ErrorResponse = { error?: { code?: string; message?: string; requestId?: string } };

// ─── K / L: Terms stamping on onboarding completion ────────────────────────

test("bearer-only profile PATCH with onboardingCompleted does not stamp terms", async () => {
  seedProfile({ displayName: "Native Reader" });
  const res = await PATCH(bearerOnly({ profile: { onboardingCompleted: true } }));
  assert.equal(res.status, 200);
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  assert.equal(putUserProfileItem.calls.length, 1, "the profile is still saved");
  const written = putUserProfileItem.calls[0]![1].profile;
  assert.equal(written.onboardingCompleted, true, "parsed field reaches the write");
  assert.equal(written.termsAcceptedAt, undefined, "no Terms stamp for a native request");
  assert.equal(written.termsVersion, undefined);
  assert.equal(awardFlowPoints.calls.length, 1, "the rest of first completion still runs");
});

test("cookie-session onboarding completion still stamps termsAcceptedAt once (profile PATCH)", async () => {
  seedProfile({ displayName: "Web Reader" });
  const res = await PATCH(cookieSession({ profile: { onboardingCompleted: true } }));
  assert.equal(res.status, 200);
  const stampedAt = profileItem?.profile.termsAcceptedAt;
  assert.equal(typeof stampedAt, "string", "web completion records Terms acceptance");
  assert.ok(!Number.isNaN(Date.parse(String(stampedAt))));
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);

  // A later PATCH (already completed) carries the stamp forward unchanged.
  const res2 = await PATCH(cookieSession({ profile: { onboardingCompleted: true, bio: "Hello" } }));
  assert.equal(res2.status, 200);
  assert.equal(profileItem?.profile.termsAcceptedAt, stampedAt, "original acceptedAt kept");
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);
  // Conduct is never stamped by onboarding.
  assert.equal(profileItem?.profile.conductAcceptedAt, undefined);
  assert.equal(profileItem?.profile.conductVersion, undefined);
});

// ─── M: consent carry-forward ───────────────────────────────────────────────

const STORED_CONSENT = {
  termsAcceptedAt: "2026-06-12T09:00:00.000Z",
  termsVersion: "2026-06-10",
  conductAcceptedAt: "2026-09-01T10:00:00.000Z",
  conductVersion: "2026-06-10",
};

test("profile PATCH never erases or overwrites conductAcceptedAt/termsAcceptedAt", async () => {
  seedProfile({ displayName: "Reader One", ...STORED_CONSENT });

  // An unrelated edit keeps all four consent fields.
  const res = await PATCH(bearerOnly({ displayName: "Reader Two" }));
  assert.equal(res.status, 200);
  const written = putUserProfileItem.calls[0]![1].profile;
  assert.equal(written.displayName, "Reader Two");
  for (const [key, value] of Object.entries(STORED_CONSENT)) {
    assert.equal(written[key], value, `${key} carried forward`);
  }

  // Client-supplied consent values are ignored (both overwrite and erase attempts).
  const res2 = await PATCH(
    cookieSession({
      profile: {
        termsAcceptedAt: "1999-01-01T00:00:00.000Z",
        termsVersion: "1999-01-01",
        conductAcceptedAt: null,
        conductVersion: "",
      },
    }),
  );
  assert.equal(res2.status, 200);
  const written2 = putUserProfileItem.calls[1]![1].profile;
  for (const [key, value] of Object.entries(STORED_CONSENT)) {
    assert.equal(written2[key], value, `${key} not overwritten by the client`);
  }
});

test("profile PATCH cannot create consent the server never recorded", async () => {
  seedProfile({ displayName: "Reader One" });
  const res = await PATCH(
    bearerOnly({
      profile: {
        conductAcceptedAt: "2026-09-01T10:00:00.000Z",
        conductVersion: LEGAL_TERMS_VERSION,
        termsAcceptedAt: "2026-09-01T10:00:00.000Z",
        termsVersion: LEGAL_TERMS_VERSION,
      },
    }),
  );
  assert.equal(res.status, 200);
  const written = putUserProfileItem.calls[0]![1].profile;
  for (const key of Object.keys(STORED_CONSENT)) {
    assert.equal(written[key], undefined, `${key} is not taken from the client`);
  }
});

// ─── O: display-name filter ────────────────────────────────────────────────

test("a reserved or objectionable display name returns 400 display_name_rejected and writes nothing", async () => {
  seedProfile({ displayName: "Reader One", ...STORED_CONSENT });
  const before = clone(profileItem);
  for (const name of ["ChapterFlow Admin", "Moderator", "m0d3rat0r", "Official  SUPPORT", "ChapterFlowStaff"]) {
    for (const request of [
      bearerOnly({ profile: { displayName: name } }),
      cookieSession({ displayName: name }),
    ]) {
      const res = await PATCH(request);
      assert.equal(res.status, 400, `${name}: status`);
      const payload = (await res.json()) as ErrorResponse;
      assert.equal(payload.error?.code, "display_name_rejected", `${name}: code`);
      assert.equal(typeof payload.error?.requestId, "string");
      assert.ok(
        !String(payload.error?.message).toLowerCase().includes(name.toLowerCase()),
        `${name}: the message is generic and does not echo the name`,
      );
    }
  }
  assert.equal(putUserProfileItem.calls.length, 0, "nothing is written");
  assert.deepEqual(profileItem, before, "stored profile unchanged");
});

test("a normal name containing a blocked substring is accepted", async () => {
  seedProfile({});
  for (const name of ["Badminton Fan", "Scunthorpe United", "Supportive Sam"]) {
    const res = await PATCH(bearerOnly({ profile: { displayName: name } }));
    assert.equal(res.status, 200, `${name}: accepted`);
    assert.equal(profileItem?.profile.displayName, name, `${name}: saved`);
  }
});

test("an edit that does not touch displayName is not blocked by the filter", async () => {
  seedProfile({ displayName: "Reader One" });
  const res = await PATCH(bearerOnly({ profile: { bio: "Reads on the train." } }));
  assert.equal(res.status, 200);
  assert.equal(profileItem?.profile.bio, "Reads on the train.");
});

test("a guard BookApiError maps to its envelope and nothing is written", async () => {
  guard.setError(new BookApiError(401, "unauthorized", "Sign in required."));
  const res = await PATCH(bearerOnly({ displayName: "Reader Two" }));
  assert.equal(res.status, 401);
  const payload = (await res.json()) as ErrorResponse;
  assert.equal(payload.error?.code, "unauthorized");
  assert.equal(putUserProfileItem.calls.length, 0);
});

// ─── main #639: concurrency-safe save and the 5-minute daily goal ───────────

test("profile PATCH saves through updateUserProfileItem and keeps a consent recorded during a lost race", async () => {
  seedProfile({ displayName: "Reader One" });
  // Another device records Code of Conduct acceptance between this save's read
  // and its write, so the first conditional write loses and the save re-applies.
  concurrentWrite = () => {
    assert.ok(profileItem);
    profileItem.profile.conductAcceptedAt = STORED_CONSENT.conductAcceptedAt;
    profileItem.profile.conductVersion = STORED_CONSENT.conductVersion;
    profileItem.updatedAt = "2026-09-29T08:00:00.000Z";
  };
  const res = await PATCH(bearerOnly({ profile: { displayName: "Reader Two" } }));
  assert.equal(res.status, 200);
  assert.equal(updateUserProfileItem.calls.length, 1, "the save goes through the conditional loop");
  assert.equal(putUserProfileItem.calls.length, 1, "only the re-applied attempt is written");
  const written = putUserProfileItem.calls[0]![1].profile;
  assert.equal(written.displayName, "Reader Two");
  assert.equal(written.conductAcceptedAt, STORED_CONSENT.conductAcceptedAt, "the concurrent consent is kept");
  assert.equal(written.conductVersion, STORED_CONSENT.conductVersion);
});

test("a 5-minute daily goal is stored as 5", async () => {
  seedProfile({});
  const res = await PATCH(bearerOnly({ profile: { dailyGoalMinutes: 5 } }));
  assert.equal(res.status, 200);
  assert.equal(putUserProfileItem.calls[0]![1].profile.dailyGoalMinutes, 5);
});
