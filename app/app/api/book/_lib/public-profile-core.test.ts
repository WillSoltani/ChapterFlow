/**
 * W1-BE-PROFILE-PREFS stage 3 — pure decisions behind
 * `GET /book/users/{userId}/profile` (backend half of CL-115; CL-005 toggles).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   E  hidden streak and books-finished are null unless the owner opted in
 *   F  access: self allowed; blocked either way → 403 blocked; stranger, ended
 *      pair, deleted/deactivated target, missing profile → one identical 404
 * Invariants 13-16, 18-19 at the decision level; the route test pins the seams.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "./errors";
import { BLOCK_REFUSAL_CODE, BLOCK_REFUSAL_MESSAGE, SAFETY_USER_ID_MAX_LENGTH } from "./safety-core";
import {
  INVALID_USER_ID_CODE,
  PUBLIC_PROFILE_CACHE_CONTROL,
  PUBLIC_PROFILE_FIELDS,
  PUBLIC_PROFILE_NOT_FOUND_CODE,
  PUBLIC_PROFILE_NOT_FOUND_MESSAGE,
  PUBLIC_PROFILE_TIERS,
  assertPublicProfileAccess,
  buildPublicProfile,
  decidePublicProfileAccess,
  parsePublicProfileUserId,
  readPublicProfileVisibility,
  type PublicProfileAccessFacts,
  type PublicProfileProjectionInput,
} from "./public-profile-core";

// ─── Access (target F) ───────────────────────────────────────────────────────

function facts(overrides: Partial<PublicProfileAccessFacts> = {}): PublicProfileAccessFacts {
  return {
    viewerId: "viewer",
    targetId: "partner",
    blockedEitherWay: false,
    activePartnerId: "partner",
    targetAccountStatus: null,
    targetProfileExists: true,
    ...overrides,
  };
}

function refusalOf(input: PublicProfileAccessFacts): BookApiError {
  try {
    assertPublicProfileAccess(input);
  } catch (error) {
    assert.ok(error instanceof BookApiError, "the refusal must be a BookApiError");
    return error;
  }
  assert.fail("expected a refusal");
}

test("the active partner and the viewer themselves are allowed", () => {
  assert.equal(decidePublicProfileAccess(facts()), "allow");
  assert.equal(decidePublicProfileAccess(facts({ targetAccountStatus: "active" })), "allow");
  // Self: no pair needed.
  assert.equal(
    decidePublicProfileAccess(facts({ targetId: "viewer", activePartnerId: null })),
    "allow"
  );
  assert.doesNotThrow(() => assertPublicProfileAccess(facts()));
});

test("blocked either way returns 403 blocked with the shared symmetric message", () => {
  // isBlockedEitherWay is one boolean for both directions; it wins over the pair.
  assert.equal(decidePublicProfileAccess(facts({ blockedEitherWay: true })), "blocked");
  // A blocked stranger is still refused as blocked, not as not_found.
  assert.equal(
    decidePublicProfileAccess(facts({ blockedEitherWay: true, activePartnerId: null })),
    "blocked"
  );
  const refusal = refusalOf(facts({ blockedEitherWay: true }));
  assert.equal(refusal.status, 403);
  assert.equal(refusal.code, BLOCK_REFUSAL_CODE);
  assert.equal(refusal.message, BLOCK_REFUSAL_MESSAGE);
  assert.equal(refusal.details, undefined);
});

test("stranger and ended-pair viewers get 404 not_found with an identical body", () => {
  const cases: Array<[string, PublicProfileAccessFacts]> = [
    ["stranger (viewer has no active pair)", facts({ activePartnerId: null })],
    ["ended pair (no active row remains)", facts({ activePartnerId: null })],
    ["viewer's active partner is someone else", facts({ activePartnerId: "someone-else" })],
    ["deleted target", facts({ targetAccountStatus: "deleted" })],
    ["deactivated target", facts({ targetAccountStatus: "deactivated" })],
    ["target has no profile item", facts({ targetProfileExists: false })],
    [
      "self with no profile item",
      facts({ targetId: "viewer", activePartnerId: null, targetProfileExists: false }),
    ],
  ];
  const bodies = cases.map(([label, input]) => {
    assert.equal(decidePublicProfileAccess(input), "not_found", label);
    const refusal = refusalOf(input);
    return JSON.stringify({
      status: refusal.status,
      code: refusal.code,
      message: refusal.message,
      details: refusal.details ?? null,
    });
  });
  for (const body of bodies) assert.equal(body, bodies[0]);
  assert.deepEqual(JSON.parse(bodies[0] ?? "{}"), {
    status: 404,
    code: PUBLIC_PROFILE_NOT_FOUND_CODE,
    message: PUBLIC_PROFILE_NOT_FOUND_MESSAGE,
    details: null,
  });
});

test("deleted target returns 404 even to the active partner", () => {
  assert.equal(
    decidePublicProfileAccess(facts({ targetAccountStatus: "deleted", activePartnerId: "partner" })),
    "not_found"
  );
  assert.equal(refusalOf(facts({ targetAccountStatus: "deleted" })).status, 404);
});

// ─── Path id (400 invalid_user_id) ───────────────────────────────────────────

test("an empty or over-long userId is 400 invalid_user_id", () => {
  for (const bad of ["", "   ", undefined, null, 42, "x".repeat(SAFETY_USER_ID_MAX_LENGTH + 1)]) {
    assert.throws(
      () => parsePublicProfileUserId(bad),
      (error: unknown) =>
        error instanceof BookApiError && error.status === 400 && error.code === INVALID_USER_ID_CODE,
      String(bad)
    );
  }
  assert.equal(parsePublicProfileUserId("x".repeat(SAFETY_USER_ID_MAX_LENGTH)).length, 200);
  assert.equal(parsePublicProfileUserId("  user-2  "), "user-2");
});

// ─── Visibility and projection (target E, invariants 16, 18, 19) ─────────────

function projection(overrides: Partial<PublicProfileProjectionInput> = {}): PublicProfileProjectionInput {
  return {
    targetId: "partner",
    profileItem: {
      profile: {
        displayName: "Synthetic Partner",
        email: "partner@private.test",
        name: "Real Legal Name",
        givenName: "Real",
        familyName: "Name",
        avatarDataUrl: "data:image/png;base64,AAAA",
        location: { countryCode: "CA", city: "Toronto" },
        settings: { privacy: { publicProfile: { showStreak: true } } },
        claims: { sub: "partner", "cognito:username": "partner-login" },
        termsAcceptedAt: "2026-06-12T09:00:00.000Z",
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    visibility: { showStreak: false, showBooksFinished: false },
    tier: "analyst",
    currentStreak: 12,
    booksCompleted: 4,
    badgeCount: 3,
    ...overrides,
  };
}

test("absent settings mean hidden; only an exact true shows a toggle", () => {
  assert.deepEqual(readPublicProfileVisibility(null), { showStreak: false, showBooksFinished: false });
  assert.deepEqual(readPublicProfileVisibility(undefined), { showStreak: false, showBooksFinished: false });
  assert.deepEqual(readPublicProfileVisibility({}), { showStreak: false, showBooksFinished: false });
  assert.deepEqual(readPublicProfileVisibility({ privacy: {} }), {
    showStreak: false,
    showBooksFinished: false,
  });
  // Toggles at the wrong level are not the stored toggles.
  assert.deepEqual(readPublicProfileVisibility({ privacy: { showStreak: true } }), {
    showStreak: false,
    showBooksFinished: false,
  });
  // Truthy but not `true` (legacy or malformed rows) stays hidden.
  for (const value of ["true", "yes", 1, {}, []]) {
    assert.deepEqual(
      readPublicProfileVisibility({
        privacy: { publicProfile: { showStreak: value, showBooksFinished: value } },
      }),
      { showStreak: false, showBooksFinished: false },
      JSON.stringify(value)
    );
  }
  assert.deepEqual(
    readPublicProfileVisibility({ privacy: { publicProfile: { showStreak: true } } }),
    { showStreak: true, showBooksFinished: false }
  );
  assert.deepEqual(
    readPublicProfileVisibility({
      privacy: { publicProfile: { showStreak: true, showBooksFinished: true } },
    }),
    { showStreak: true, showBooksFinished: true }
  );
});

test("hidden streak and books-finished are null unless the owner opted in", () => {
  const hidden = buildPublicProfile(projection());
  assert.equal(hidden.profile.currentStreak, null);
  assert.equal(hidden.profile.booksFinished, null);

  const streakOnly = buildPublicProfile(
    projection({ visibility: { showStreak: true, showBooksFinished: false } })
  );
  assert.equal(streakOnly.profile.currentStreak, 12);
  assert.equal(streakOnly.profile.booksFinished, null);

  const booksOnly = buildPublicProfile(
    projection({ visibility: { showStreak: false, showBooksFinished: true } })
  );
  assert.equal(booksOnly.profile.currentStreak, null);
  assert.equal(booksOnly.profile.booksFinished, 4);

  const both = buildPublicProfile(
    projection({ visibility: { showStreak: true, showBooksFinished: true } })
  );
  assert.equal(both.profile.currentStreak, 12);
  assert.equal(both.profile.booksFinished, 4);

  // Shown but unknown (no streak row) is null, never an invented zero.
  const unknownStreak = buildPublicProfile(
    projection({ visibility: { showStreak: true, showBooksFinished: false }, currentStreak: null })
  );
  assert.equal(unknownStreak.profile.currentStreak, null);
});

test("the projection carries exactly the Contracts fields and nothing private", () => {
  const body = buildPublicProfile(
    projection({ visibility: { showStreak: true, showBooksFinished: true } })
  );
  assert.deepEqual(Object.keys(body), ["profile"]);
  assert.deepEqual(Object.keys(body.profile), [...PUBLIC_PROFILE_FIELDS]);
  assert.deepEqual(body, {
    profile: {
      userId: "partner",
      displayName: "Synthetic Partner",
      avatarUrl: null,
      avatarEmoji: null,
      tier: "analyst",
      currentStreak: 12,
      booksFinished: 4,
      equippedFrame: null,
      equippedTheme: null,
      badgeCount: 3,
      joinedAt: "2026-01-01T00:00:00.000Z",
    },
  });
  const wire = JSON.stringify(body);
  for (const secret of [
    "partner@private.test",
    "Real Legal Name",
    "data:image",
    "Toronto",
    "cognito",
    "partner-login",
    "termsAcceptedAt",
    "settings",
    "privacy",
  ]) {
    assert.equal(wire.includes(secret), false, `wire leaks ${secret}`);
  }
});

test("displayName is the chosen name or null; joinedAt is the profile createdAt or null", () => {
  const blankName = buildPublicProfile(
    projection({ profileItem: { profile: { displayName: "   " }, createdAt: "" } })
  );
  assert.equal(blankName.profile.displayName, null);
  assert.equal(blankName.profile.joinedAt, null);
  const nonString = buildPublicProfile(
    projection({ profileItem: { profile: { displayName: 7 }, createdAt: "2026-02-02T00:00:00.000Z" } })
  );
  assert.equal(nonString.profile.displayName, null);
  assert.equal(nonString.profile.joinedAt, "2026-02-02T00:00:00.000Z");
});

test("tier is the stored tier name and badgeCount the award count", () => {
  for (const tier of PUBLIC_PROFILE_TIERS) {
    assert.equal(buildPublicProfile(projection({ tier })).profile.tier, tier);
  }
  assert.deepEqual([...PUBLIC_PROFILE_TIERS], ["reader", "analyst", "synthesizer", "polymath", "luminary"]);
  assert.equal(buildPublicProfile(projection({ badgeCount: 0 })).profile.badgeCount, 0);
  // A tier outside the enum is corrupt data: refused, never displayed.
  assert.throws(() => buildPublicProfile(projection({ tier: "grandmaster" })));
  assert.throws(() => buildPublicProfile(projection({ tier: undefined })));
});

test("the public profile is never shared-cacheable", () => {
  assert.equal(PUBLIC_PROFILE_CACHE_CONTROL, "private, no-store");
  assert.equal(/\bpublic\b/.test(PUBLIC_PROFILE_CACHE_CONTROL), false);
});
