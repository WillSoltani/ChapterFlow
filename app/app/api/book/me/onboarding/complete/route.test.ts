/**
 * Route seams for `POST /book/me/onboarding/complete` (W1-BE-PROFILE-PREFS
 * stage 4, CR1-thin-feature-correctness-11).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   J  bearer-only onboarding completion never stamps termsAcceptedAt
 *   L  cookie-session onboarding completion still stamps termsAcceptedAt once
 * Invariants 22-24. The stamp decision itself lives in
 * `_lib/terms-consent-core.ts` (+ its test); here we pin the seams.
 *
 * The profile store is in memory and implementation-agnostic: a stamp is
 * observed whether the route writes it through `putUserProfileItem` (the base
 * behaviour) or through the consent-only `updateUserProfileConsent` helper, so
 * the test says what is stored, not how.
 *
 * Credential kinds (auth-credential-core `isHeaderAuthenticatedRequest`):
 *   native = `authorization: Bearer x` with no cookie;
 *   web    = `cookie: id_token=x` plus the same-origin header the CSRF guard needs.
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

// http.ts (loaded real) does `error instanceof AuthError` — provide a class.
class StubAuthError extends Error {}

type ProfileItem = {
  userId: string;
  profile: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

let profileItem: ProfileItem | null = null;
let settingsStored: Record<string, unknown> = {};
let awarded = true;

function currentProfile(): Record<string, unknown> | undefined {
  return profileItem?.profile;
}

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
// Mirrors the real helper's contract: `decide` sees the stored profile and
// returns only the consent attributes to set (or null for no write).
const updateUserProfileConsent = makeSpy(
  async (
    _table: string,
    userId: string,
    decide: (stored: Record<string, unknown>) => Record<string, string> | null,
  ) => {
    const fields = decide(clone(profileItem?.profile ?? {}));
    if (!fields) return clone(profileItem);
    const now = "2026-09-30T12:00:00.000Z";
    profileItem = {
      userId,
      profile: { ...(profileItem?.profile ?? {}), ...fields },
      createdAt: profileItem?.createdAt ?? now,
      updatedAt: now,
    };
    return clone(profileItem);
  },
);
const updateUserSettingsItem = makeSpy(
  async (
    _table: string,
    userId: string,
    apply: (current: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    settingsStored = apply(clone(settingsStored));
    return {
      userId,
      settings: clone(settingsStored),
      createdAt: "2026-09-30T12:00:00.000Z",
      updatedAt: "2026-09-30T12:00:00.000Z",
    };
  },
);

const awardFlowPoints = makeSpy(async () => ({ awarded, state: { points: 120 } }));
const createReferralClaimFromCode = makeSpy(async () => ({ created: false }));
const updateStreakOnLoopComplete = makeSpy(async () => ({ streak: { currentStreak: 1 } }));
const recordRiskSignals = makeSpy(async () => null);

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
    updateUserProfileConsent,
    updateUserSettingsItem,
  },
  "@/app/app/api/book/_lib/starter-prescription": {
    generateStarterPrescription: () => ({ bookIds: [] }),
  },
  "@/app/app/api/book/_lib/flow-points-repo": {
    awardFlowPoints,
    createReferralClaimFromCode,
  },
  "@/app/app/api/book/_lib/streak-repo": { updateStreakOnLoopComplete },
  "@/app/app/api/book/_lib/analytics-repo": {
    analyticsTrackOnboarding: async () => undefined,
    analyticsTrackFlowPointsTransaction: async () => undefined,
    analyticsTrackReferral: async () => undefined,
  },
  "@/app/app/api/book/_lib/abuse": { recordRiskSignals },
  "@/app/auth/_lib/auth-cookie": { getAuthCookieBase: () => ({ path: "/" }) },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

beforeEach(() => {
  guard.reset();
  profileItem = null;
  settingsStored = {};
  awarded = true;
  for (const spy of [
    getUserProfileItem,
    putUserProfileItem,
    updateUserProfileConsent,
    updateUserSettingsItem,
    awardFlowPoints,
    updateStreakOnLoopComplete,
  ]) {
    spy.calls.length = 0;
  }
});

after(() => {
  harness.restore();
});

const URL_COMPLETE = "https://app.chapterflow.ca/app/api/book/me/onboarding/complete";
const ONBOARDING_BODY = {
  motivation: "career",
  interests: ["leadership"],
  tone: "gentle",
  dailyGoal: 10,
  chapterOrder: "scenarios_first",
  starterShelf: ["book-1"],
  firstQuizScore: 3,
  timezone: "America/Toronto",
};

function bearerOnly(body: unknown = ONBOARDING_BODY): Request {
  return new Request(URL_COMPLETE, {
    method: "POST",
    headers: { authorization: "Bearer x", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function cookieSession(body: unknown = ONBOARDING_BODY): Request {
  return new Request(URL_COMPLETE, {
    method: "POST",
    headers: {
      cookie: "id_token=x",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Every key a whole-profile put carried (the consent helper is observed through the store). */
function writtenConsentKeys(): string[] {
  const keys = new Set<string>();
  for (const call of putUserProfileItem.calls) {
    for (const key of Object.keys(call[1].profile)) keys.add(key);
  }
  return [...keys];
}

test("bearer-only onboarding completion never stamps termsAcceptedAt", async () => {
  profileItem = {
    userId: "user-1",
    profile: { displayName: "Native Reader" },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
  const res = await POST(bearerOnly());
  assert.equal(res.status, 200, "completion itself still succeeds");
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  // Parsed field reaches the settings write.
  assert.equal(updateUserSettingsItem.calls.length, 1);
  assert.equal((settingsStored.onboarding as { tone?: string }).tone, "gentle");
  const payload = (await res.json()) as { success?: boolean; points?: number; currentStreak?: number };
  assert.equal(payload.success, true);

  assert.equal(profileItem?.profile.termsAcceptedAt, undefined, "no Terms stamp stored");
  assert.equal(profileItem?.profile.termsVersion, undefined, "no Terms version stored");
  assert.ok(
    !writtenConsentKeys().includes("termsAcceptedAt"),
    "no profile put carries termsAcceptedAt",
  );
  assert.deepEqual(profileItem?.profile, { displayName: "Native Reader" }, "profile untouched");
});

test("bearer-only onboarding completion does not stamp when no profile item exists", async () => {
  const res = await POST(bearerOnly());
  assert.equal(res.status, 200);
  assert.equal(profileItem, null, "no profile item is created for a native completion");
  assert.equal(putUserProfileItem.calls.length, 0);
});

test("cookie-session onboarding completion still stamps termsAcceptedAt once", async () => {
  const res = await POST(cookieSession());
  assert.equal(res.status, 200);
  assert.equal(guard.requireActiveBookUser.calls.length, 1, "guard invoked");
  const stampedAt = profileItem?.profile.termsAcceptedAt;
  assert.equal(typeof stampedAt, "string", "web completion records Terms acceptance");
  assert.ok(!Number.isNaN(Date.parse(String(stampedAt))), "the stamp is an ISO time");
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);

  // A later first-completion signal never re-stamps a recorded acceptance.
  const res2 = await POST(cookieSession());
  assert.equal(res2.status, 200);
  assert.equal(profileItem?.profile.termsAcceptedAt, stampedAt, "original acceptedAt kept");
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);
});

test("the onboarding stamp writes only the consent attributes, never a whole-profile put", async () => {
  profileItem = {
    userId: "user-1",
    profile: { displayName: "Web Reader" },
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
  const res = await POST(cookieSession());
  assert.equal(res.status, 200);
  assert.equal(putUserProfileItem.calls.length, 0, "no blind put of the whole profile");
  assert.equal(updateUserProfileConsent.calls.length, 1, "one consent-only write");
  assert.equal(updateUserProfileConsent.calls[0]?.[1], "user-1", "scoped to the guard's user");
  assert.equal(profileItem?.profile.displayName, "Web Reader");
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);
});

test("cookie-session completion keeps an earlier recorded Terms acceptance and the rest of the profile", async () => {
  profileItem = {
    userId: "user-1",
    profile: {
      displayName: "Web Reader",
      termsAcceptedAt: "2026-06-12T09:00:00.000Z",
      termsVersion: "2026-01-01",
    },
    createdAt: "2026-06-12T09:00:00.000Z",
    updatedAt: "2026-06-12T09:00:00.000Z",
  };
  const res = await POST(cookieSession());
  assert.equal(res.status, 200);
  assert.equal(profileItem?.profile.termsAcceptedAt, "2026-06-12T09:00:00.000Z");
  assert.equal(profileItem?.profile.termsVersion, "2026-01-01");
  assert.equal(profileItem?.profile.displayName, "Web Reader");
});

test("a request carrying both a Bearer header and the id_token cookie is a web session", async () => {
  const res = await POST(
    new Request(URL_COMPLETE, {
      method: "POST",
      headers: {
        authorization: "Bearer x",
        cookie: "id_token=x",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify(ONBOARDING_BODY),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(profileItem?.profile.termsVersion, LEGAL_TERMS_VERSION);
});

test("onboarding never stamps Code of Conduct acceptance for any client", async () => {
  await POST(cookieSession());
  assert.equal(profileItem?.profile.conductAcceptedAt, undefined);
  assert.equal(profileItem?.profile.conductVersion, undefined);
  profileItem = null;
  await POST(bearerOnly());
  assert.equal(profileItem, null);
  // A body that tries to smuggle consent in is ignored for both clients.
  profileItem = null;
  await POST(
    cookieSession({ ...ONBOARDING_BODY, conductAcceptedAt: "2020-01-01T00:00:00.000Z" }),
  );
  // Read through a function: TypeScript narrowed `profileItem` to null above.
  assert.equal(currentProfile()?.conductAcceptedAt, undefined);
  assert.equal(typeof currentProfile()?.termsAcceptedAt, "string", "the web stamp still ran");
});

test("the stamp runs only on the first completion (award not re-credited)", async () => {
  awarded = false;
  const res = await POST(cookieSession());
  assert.equal(res.status, 200);
  assert.equal(profileItem, null, "a repeat completion does not stamp");
});

test("a guard BookApiError maps to its envelope and nothing is written", async () => {
  guard.setError(new BookApiError(401, "unauthorized", "Sign in required."));
  const res = await POST(bearerOnly());
  assert.equal(res.status, 401);
  const payload = (await res.json()) as { error?: { code?: string } };
  assert.equal(payload.error?.code, "unauthorized");
  assert.equal(updateUserSettingsItem.calls.length, 0);
  assert.equal(profileItem, null);
});
