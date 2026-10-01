/**
 * W1-BE-PROFILE-PREFS stage 4 — pure consent decisions
 * (CR1-thin-feature-correctness-11; OD-20; invariants 22-27).
 *
 * Red-team targets (brief `W1-BE-PROFILE-PREFS.md`):
 *   J/K/L  onboarding stamps Terms only for a cookie (web) session, never for a
 *          Bearer-only request, and never Code of Conduct
 *   M      consent carries forward from the stored profile; client values ignored
 *   N      POST terms records only the named documents; a stale version is 409
 *          terms_version_mismatch; re-accepting keeps the original acceptedAt
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BookApiError } from "./errors";
import {
  CONSENT_PROFILE_KEYS,
  TERMS_VERSION_MISMATCH_CODE,
  applyTermsAcceptance,
  buildTermsStatus,
  carryForwardConsent,
  mayStampTermsOnOnboarding,
  onboardingTermsStamp,
  parseTermsAcceptance,
  readStoredConsent,
} from "./terms-consent-core";
import { LEGAL_TERMS_VERSION } from "@/lib/legal-entity";

const CURRENT = LEGAL_TERMS_VERSION;
const NOW = "2026-09-30T12:00:00.000Z";

const BEARER_ONLY = { authorizationHeader: "Bearer x", cookieHeader: null };
const COOKIE = { authorizationHeader: null, cookieHeader: "id_token=x" };
const BOTH = { authorizationHeader: "Bearer x", cookieHeader: "theme=dark; id_token=x" };

function refusal(run: () => unknown): BookApiError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof BookApiError, "the refusal is a BookApiError");
    return error;
  }
  assert.fail("expected a refusal");
}

// ─── Onboarding stamp (J, K, L; invariants 22-24) ──────────────────────────

test("bearer-only onboarding completion never stamps termsAcceptedAt", () => {
  for (const storedProfile of [null, {}, { displayName: "Reader" }]) {
    assert.equal(mayStampTermsOnOnboarding({ ...BEARER_ONLY, storedProfile }), false);
    assert.equal(
      onboardingTermsStamp({ ...BEARER_ONLY, storedProfile, now: NOW, currentVersion: CURRENT }),
      null,
    );
  }
  // An empty id_token cookie is no cookie session: still Bearer-only.
  assert.equal(
    mayStampTermsOnOnboarding({
      authorizationHeader: "Bearer x",
      cookieHeader: "id_token=",
      storedProfile: {},
    }),
    false,
  );
});

test("cookie-session onboarding completion still stamps termsAcceptedAt once", () => {
  for (const credentials of [COOKIE, BOTH]) {
    assert.deepEqual(
      onboardingTermsStamp({ ...credentials, storedProfile: {}, now: NOW, currentVersion: CURRENT }),
      { termsAcceptedAt: NOW, termsVersion: CURRENT },
    );
    // Once: a recorded acceptance (any version) is never re-stamped.
    assert.equal(
      onboardingTermsStamp({
        ...credentials,
        storedProfile: { termsAcceptedAt: "2026-01-01T00:00:00.000Z", termsVersion: "2026-01-01" },
        now: NOW,
        currentVersion: CURRENT,
      }),
      null,
    );
  }
});

test("onboarding never stamps Code of Conduct acceptance", () => {
  const stamp = onboardingTermsStamp({ ...COOKIE, storedProfile: {}, now: NOW, currentVersion: CURRENT });
  assert.deepEqual(Object.keys(stamp ?? {}).sort(), ["termsAcceptedAt", "termsVersion"]);
});

// ─── Carry-forward (M; invariant 26) ───────────────────────────────────────

test("profile PATCH never erases or overwrites conductAcceptedAt/termsAcceptedAt", () => {
  const stored = {
    displayName: "Old",
    termsAcceptedAt: "2026-06-12T09:00:00.000Z",
    termsVersion: CURRENT,
    conductAcceptedAt: "2026-09-01T10:00:00.000Z",
    conductVersion: CURRENT,
  };
  const next = carryForwardConsent(
    {
      displayName: "New",
      termsAcceptedAt: "1999-01-01T00:00:00.000Z",
      conductAcceptedAt: null,
      conductVersion: "",
    },
    stored,
  );
  assert.deepEqual(next, {
    displayName: "New",
    termsAcceptedAt: "2026-06-12T09:00:00.000Z",
    termsVersion: CURRENT,
    conductAcceptedAt: "2026-09-01T10:00:00.000Z",
    conductVersion: CURRENT,
  });
  // Nothing stored → client consent is dropped, not adopted.
  assert.deepEqual(
    carryForwardConsent({ displayName: "New", conductAcceptedAt: NOW, conductVersion: CURRENT }, null),
    { displayName: "New" },
  );
});

test("readStoredConsent keeps only non-empty strings of the four keys", () => {
  assert.deepEqual(
    readStoredConsent({
      termsAcceptedAt: "2026-06-12T09:00:00.000Z",
      termsVersion: 20260610,
      conductAcceptedAt: "",
      conductVersion: null,
      displayName: "x",
    }),
    { termsAcceptedAt: "2026-06-12T09:00:00.000Z" },
  );
  assert.deepEqual(readStoredConsent(null), {});
  assert.deepEqual(readStoredConsent(["termsAcceptedAt"]), {});
  assert.deepEqual([...CONSENT_PROFILE_KEYS].sort(), [
    "conductAcceptedAt",
    "conductVersion",
    "termsAcceptedAt",
    "termsVersion",
  ]);
});

// ─── Explicit acceptance (N; invariant 25) ─────────────────────────────────

test("POST terms records only the named documents", () => {
  const onlyConduct = applyTermsAcceptance({
    storedProfile: { termsAcceptedAt: "2026-06-12T09:00:00.000Z", termsVersion: CURRENT },
    request: { version: CURRENT, documents: ["conduct"] },
    currentVersion: CURRENT,
    now: NOW,
  });
  assert.deepEqual(onlyConduct, { conductAcceptedAt: NOW, conductVersion: CURRENT });

  const onlyTerms = applyTermsAcceptance({
    storedProfile: {},
    request: { version: CURRENT, documents: ["terms"] },
    currentVersion: CURRENT,
    now: NOW,
  });
  assert.deepEqual(onlyTerms, { termsAcceptedAt: NOW, termsVersion: CURRENT });

  const both = applyTermsAcceptance({
    storedProfile: null,
    request: { version: CURRENT, documents: ["terms", "conduct"] },
    currentVersion: CURRENT,
    now: NOW,
  });
  assert.deepEqual(both, {
    termsAcceptedAt: NOW,
    termsVersion: CURRENT,
    conductAcceptedAt: NOW,
    conductVersion: CURRENT,
  });
});

test("a stale version returns 409 terms_version_mismatch and writes nothing", () => {
  for (const version of ["2026-01-01", "2099-12-31"]) {
    const error = refusal(() =>
      applyTermsAcceptance({
        storedProfile: {},
        request: { version, documents: ["terms", "conduct"] },
        currentVersion: CURRENT,
        now: NOW,
      }),
    );
    assert.equal(error.status, 409);
    assert.equal(error.code, TERMS_VERSION_MISMATCH_CODE);
    assert.equal(error.code, "terms_version_mismatch");
    assert.deepEqual(error.details, { currentTermsVersion: CURRENT });
  }
});

test("re-accepting keeps the original acceptedAt", () => {
  assert.equal(
    applyTermsAcceptance({
      storedProfile: {
        termsAcceptedAt: "2026-06-12T09:00:00.000Z",
        termsVersion: CURRENT,
        conductAcceptedAt: "2026-09-01T10:00:00.000Z",
        conductVersion: CURRENT,
      },
      request: { version: CURRENT, documents: ["terms", "conduct"] },
      currentVersion: CURRENT,
      now: NOW,
    }),
    null,
    "nothing to write",
  );
  // An acceptance of an OLDER version is replaced (new acceptedAt), the other kept.
  assert.deepEqual(
    applyTermsAcceptance({
      storedProfile: {
        termsAcceptedAt: "2026-01-01T00:00:00.000Z",
        termsVersion: "2026-01-01",
        conductAcceptedAt: "2026-09-01T10:00:00.000Z",
        conductVersion: CURRENT,
      },
      request: { version: CURRENT, documents: ["terms", "conduct"] },
      currentVersion: CURRENT,
      now: NOW,
    }),
    { termsAcceptedAt: NOW, termsVersion: CURRENT },
  );
});

test("parseTermsAcceptance accepts a non-empty duplicate-free subset of terms|conduct", () => {
  assert.deepEqual(parseTermsAcceptance({ version: CURRENT, documents: ["conduct", "terms"] }), {
    version: CURRENT,
    documents: ["conduct", "terms"],
  });
  assert.deepEqual(
    parseTermsAcceptance({ version: CURRENT, documents: ["terms"], acceptedAt: "2001-01-01" }),
    { version: CURRENT, documents: ["terms"] },
    "other keys are ignored",
  );
});

test("missing version or bad documents give 400 invalid_input", () => {
  const bodies: unknown[] = [
    null,
    "terms",
    [],
    {},
    { documents: ["terms"] },
    { version: "  ", documents: ["terms"] },
    { version: 1, documents: ["terms"] },
    { version: CURRENT },
    { version: CURRENT, documents: [] },
    { version: CURRENT, documents: "terms" },
    { version: CURRENT, documents: ["terms", "terms"] },
    { version: CURRENT, documents: ["privacy"] },
    { version: CURRENT, documents: [null] },
  ];
  for (const body of bodies) {
    const error = refusal(() => parseTermsAcceptance(body));
    assert.equal(error.status, 400, JSON.stringify(body));
    assert.equal(error.code, "invalid_input", JSON.stringify(body));
  }
});

// ─── Status view (invariant 27) ────────────────────────────────────────────

test("status requires acceptance whenever the stored version is absent or differs", () => {
  assert.deepEqual(
    buildTermsStatus(
      { termsAcceptedAt: "2026-06-12T09:00:00.000Z", termsVersion: CURRENT },
      CURRENT,
    ),
    {
      currentTermsVersion: CURRENT,
      terms: { acceptedAt: "2026-06-12T09:00:00.000Z", version: CURRENT },
      conduct: { acceptedAt: null, version: null },
      requiresTermsAcceptance: false,
      requiresConductAcceptance: true,
    },
  );
  const stale = buildTermsStatus(
    {
      termsAcceptedAt: "2026-01-01T00:00:00.000Z",
      termsVersion: "2026-01-01",
      conductAcceptedAt: "2026-09-01T10:00:00.000Z",
      conductVersion: CURRENT,
    },
    CURRENT,
  );
  assert.equal(stale.requiresTermsAcceptance, true);
  assert.equal(stale.requiresConductAcceptance, false);
  // A version with no recorded time cannot be vouched for.
  assert.equal(buildTermsStatus({ termsVersion: CURRENT }, CURRENT).requiresTermsAcceptance, true);
  const none = buildTermsStatus(null, CURRENT);
  assert.equal(none.requiresTermsAcceptance, true);
  assert.equal(none.requiresConductAcceptance, true);
});
