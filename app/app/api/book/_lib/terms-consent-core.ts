/**
 * terms-consent-core.ts — pure decisions for recording Terms and Code of Conduct
 * acceptance (W1-BE-PROFILE-PREFS, CR1-thin-feature-correctness-11; OD-20).
 *
 * No `server-only`, no storage: routes read the stored profile, ask this module
 * what to write, and write only the consent attributes it returns.
 *
 * Storage (on the profile item's `profile` map, read raw by `me/export`):
 *   termsAcceptedAt / termsVersion      — Terms + Privacy Policy
 *   conductAcceptedAt / conductVersion  — Code of Conduct
 *
 * Four rules live here:
 *
 *  1. ONBOARDING STAMP. Onboarding may record Terms acceptance only for a
 *     cookie (web) session, whose sign-up page shows the Terms, and only when
 *     none is recorded yet. A Bearer-only request (the native app) was never
 *     shown the Terms, so it never stamps (`isHeaderAuthenticatedRequest`, the
 *     same credential test the CSRF guard uses). Onboarding never stamps
 *     Code of Conduct acceptance for any client.
 *
 *  2. CARRY-FORWARD. Consent is server-authoritative: the four fields always
 *     come from the stored profile. Client-supplied values are ignored, and a
 *     profile rewrite never drops them.
 *
 *  3. EXPLICIT ACCEPTANCE (`POST /book/me/terms`). Only the documents named in
 *     the body, only at the current `LEGAL_TERMS_VERSION`. Another version is
 *     409 `terms_version_mismatch` and nothing is written. Re-accepting the
 *     version already recorded keeps the original `acceptedAt`.
 *
 *  4. STATUS VIEW (`GET /book/me/terms`). `requires*Acceptance` is true unless
 *     the stored acceptance is at the current version (with its timestamp).
 */
import { isHeaderAuthenticatedRequest } from "@/app/app/api/_lib/auth-credential-core";
import { BookApiError } from "./errors";

// ─── Storage keys ────────────────────────────────────────────────────────────

export const CONSENT_PROFILE_KEYS = [
  "termsAcceptedAt",
  "termsVersion",
  "conductAcceptedAt",
  "conductVersion",
] as const;

export type ConsentProfileKey = (typeof CONSENT_PROFILE_KEYS)[number];

/** The consent attributes as stored; a key is present only when it is a string. */
export type StoredConsent = Partial<Record<ConsentProfileKey, string>>;

export const TERMS_DOCUMENTS = ["terms", "conduct"] as const;
export type TermsDocument = (typeof TERMS_DOCUMENTS)[number];

const DOCUMENT_KEYS: Record<TermsDocument, { acceptedAt: ConsentProfileKey; version: ConsentProfileKey }> = {
  terms: { acceptedAt: "termsAcceptedAt", version: "termsVersion" },
  conduct: { acceptedAt: "conductAcceptedAt", version: "conductVersion" },
};

export const TERMS_VERSION_MISMATCH_CODE = "terms_version_mismatch";
export const TERMS_INVALID_INPUT_CODE = "invalid_input";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The consent attributes of a stored profile. Non-string values count as absent. */
export function readStoredConsent(profile: unknown): StoredConsent {
  const raw = asRecord(profile);
  const out: StoredConsent = {};
  for (const key of CONSENT_PROFILE_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

// ─── 1. Onboarding stamp ─────────────────────────────────────────────────────

export type OnboardingStampInput = {
  authorizationHeader: string | null | undefined;
  cookieHeader: string | null | undefined;
  storedProfile: unknown;
};

/**
 * May onboarding completion record Terms acceptance? Only for a cookie (web)
 * session with no acceptance recorded yet. Never for a Bearer-only request.
 */
export function mayStampTermsOnOnboarding(input: OnboardingStampInput): boolean {
  if (
    isHeaderAuthenticatedRequest({
      authorizationHeader: input.authorizationHeader,
      cookieHeader: input.cookieHeader,
    })
  ) {
    return false;
  }
  return readStoredConsent(input.storedProfile).termsAcceptedAt === undefined;
}

/**
 * The attributes onboarding writes, or `null` for no write. Terms only: the
 * Code of Conduct is never stamped here.
 */
export function onboardingTermsStamp(
  input: OnboardingStampInput & { now: string; currentVersion: string },
): Pick<StoredConsent, "termsAcceptedAt" | "termsVersion"> | null {
  if (!mayStampTermsOnOnboarding(input)) return null;
  return { termsAcceptedAt: input.now, termsVersion: input.currentVersion };
}

// ─── 2. Carry-forward ────────────────────────────────────────────────────────

/**
 * Returns `profile` with its four consent keys replaced by the stored ones:
 * any client-supplied consent key is removed, and every stored one is copied.
 */
export function carryForwardConsent(
  profile: Record<string, unknown>,
  storedProfile: unknown,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...profile };
  for (const key of CONSENT_PROFILE_KEYS) delete next[key];
  return { ...next, ...readStoredConsent(storedProfile) };
}

// ─── 3. Explicit acceptance ──────────────────────────────────────────────────

export type TermsAcceptanceRequest = { version: string; documents: TermsDocument[] };

function invalidInput(message: string, field: string): BookApiError {
  return new BookApiError(400, TERMS_INVALID_INPUT_CODE, message, { field });
}

/**
 * Parses `{ version, documents }`. `version` must be a non-empty string;
 * `documents` a non-empty, duplicate-free subset of `terms|conduct`.
 * Anything else is 400 `invalid_input`. Other body keys are ignored (a
 * client-sent `acceptedAt` never reaches storage).
 */
export function parseTermsAcceptance(body: unknown): TermsAcceptanceRequest {
  const raw = asRecord(body);
  const version = raw.version;
  if (typeof version !== "string" || version.trim().length === 0) {
    throw invalidInput("Say which Terms version you are accepting.", "version");
  }
  const documents = raw.documents;
  if (!Array.isArray(documents) || documents.length === 0) {
    throw invalidInput("Name at least one document to accept.", "documents");
  }
  const seen = new Set<TermsDocument>();
  for (const doc of documents) {
    if (typeof doc !== "string" || !(TERMS_DOCUMENTS as readonly string[]).includes(doc)) {
      throw invalidInput("Documents must be \"terms\" or \"conduct\".", "documents");
    }
    if (seen.has(doc as TermsDocument)) {
      throw invalidInput("Each document may be named once.", "documents");
    }
    seen.add(doc as TermsDocument);
  }
  return { version, documents: [...seen] };
}

/** 409 `terms_version_mismatch`: the client showed a version that is not current. */
export function termsVersionMismatchError(currentVersion: string): BookApiError {
  return new BookApiError(
    409,
    TERMS_VERSION_MISMATCH_CODE,
    "The Terms have been updated. Please review the current version.",
    { currentTermsVersion: currentVersion },
  );
}

function isAcceptedAtCurrent(stored: StoredConsent, doc: TermsDocument, currentVersion: string): boolean {
  const keys = DOCUMENT_KEYS[doc];
  return stored[keys.acceptedAt] !== undefined && stored[keys.version] === currentVersion;
}

/**
 * The attributes to write for an acceptance, or `null` when nothing changes.
 * Throws the 409 mismatch before deciding anything. A document already
 * accepted at the current version keeps its original `acceptedAt`; a document
 * not named is never touched.
 */
export function applyTermsAcceptance(input: {
  storedProfile: unknown;
  request: TermsAcceptanceRequest;
  currentVersion: string;
  now: string;
}): StoredConsent | null {
  if (input.request.version !== input.currentVersion) {
    throw termsVersionMismatchError(input.currentVersion);
  }
  const stored = readStoredConsent(input.storedProfile);
  const updates: StoredConsent = {};
  for (const doc of input.request.documents) {
    if (isAcceptedAtCurrent(stored, doc, input.currentVersion)) continue;
    const keys = DOCUMENT_KEYS[doc];
    updates[keys.acceptedAt] = input.now;
    updates[keys.version] = input.currentVersion;
  }
  return Object.keys(updates).length > 0 ? updates : null;
}

// ─── 4. Status view ──────────────────────────────────────────────────────────

export type TermsDocumentStatus = { acceptedAt: string | null; version: string | null };

export type TermsStatusResponse = {
  currentTermsVersion: string;
  terms: TermsDocumentStatus;
  conduct: TermsDocumentStatus;
  requiresTermsAcceptance: boolean;
  requiresConductAcceptance: boolean;
};

export function buildTermsStatus(storedProfile: unknown, currentVersion: string): TermsStatusResponse {
  const stored = readStoredConsent(storedProfile);
  const view = (doc: TermsDocument): TermsDocumentStatus => ({
    acceptedAt: stored[DOCUMENT_KEYS[doc].acceptedAt] ?? null,
    version: stored[DOCUMENT_KEYS[doc].version] ?? null,
  });
  return {
    currentTermsVersion: currentVersion,
    terms: view("terms"),
    conduct: view("conduct"),
    requiresTermsAcceptance: !isAcceptedAtCurrent(stored, "terms", currentVersion),
    requiresConductAcceptance: !isAcceptedAtCurrent(stored, "conduct", currentVersion),
  };
}
