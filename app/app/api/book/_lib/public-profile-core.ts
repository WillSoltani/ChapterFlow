/**
 * public-profile-core.ts — pure decisions for `GET /book/users/{userId}/profile`
 * (W1-BE-PROFILE-PREFS, backend half of CL-115; OD-11).
 *
 * Two decisions live here, both storage- and framework-agnostic (no
 * `server-only`, no DynamoDB) so they are unit-tested directly:
 *
 *  1. ACCESS. Who may see whose profile. Under OD-11 the only way the native app
 *     learns another user's id is the active pair (`GET /book/me/pairs`), so the
 *     route serves the viewer's own profile and their active partner's, nothing
 *     else. A block in either direction is the shared 403 `blocked` refusal
 *     (safety-core). Every other refusal (stranger, ended pair, deleted or
 *     deactivated account, no profile item) is ONE identical 404 `not_found`, so
 *     the route is not an existence oracle for arbitrary ids.
 *
 *  2. PROJECTION. What is shown. The response is built from an explicit
 *     allowlist of fields (never by copying the stored profile), and the two
 *     owner-controlled numbers are gated on the stored toggles in
 *     `settings.privacy.publicProfile` (settings-patch-core): each is shown only
 *     when its toggle is exactly `true`. Absent settings mean hidden.
 *
 * `booksFinished` is NOT computed here. The route derives it with the same
 * `summarizeProgress` call `GET /book/me/progress` makes (so the number equals
 * that route's `summary.booksCompleted` for the same stored rows) and hands the
 * count in; this core only decides whether it may be shown.
 */
import { BookApiError } from "./errors";
import { SAFETY_USER_ID_MAX_LENGTH, blockRefusalError } from "./safety-core";
import type { PublicProfilePrivacySettings } from "./settings-patch-core";
import type { AccountStatus, TierName } from "./types";

// ─── Wire shape ──────────────────────────────────────────────────────────────

/** The tier names a public profile may carry (`types.ts` `TierName`). */
export const PUBLIC_PROFILE_TIERS: readonly TierName[] = [
  "reader",
  "analyst",
  "synthesizer",
  "polymath",
  "luminary",
];

/**
 * The 200 body's `profile` object. Every key is always present (the iOS
 * `PublicProfile` decoder requires `userId`, `tier` and `badgeCount` and treats
 * the rest as nullable). `avatarUrl`, `avatarEmoji`, `equippedFrame` and
 * `equippedTheme` are always `null` in v1: there is no server source for them
 * (OD-30 removes `avatarEmoji` from iOS v1), and the server never displays a
 * value it does not hold.
 */
export type PublicProfile = {
  userId: string;
  displayName: string | null;
  avatarUrl: null;
  avatarEmoji: null;
  tier: TierName;
  currentStreak: number | null;
  booksFinished: number | null;
  equippedFrame: null;
  equippedTheme: null;
  badgeCount: number;
  joinedAt: string | null;
};

export type PublicProfileResponse = { profile: PublicProfile };

/** The exact key set of {@link PublicProfile}, in wire order. */
export const PUBLIC_PROFILE_FIELDS = [
  "userId",
  "displayName",
  "avatarUrl",
  "avatarEmoji",
  "tier",
  "currentStreak",
  "booksFinished",
  "equippedFrame",
  "equippedTheme",
  "badgeCount",
  "joinedAt",
] as const satisfies ReadonlyArray<keyof PublicProfile>;

/** Never shared: a public profile may be served to another account. */
export const PUBLIC_PROFILE_CACHE_CONTROL = "private, no-store";

// ─── Errors ──────────────────────────────────────────────────────────────────

export const PUBLIC_PROFILE_NOT_FOUND_CODE = "not_found";
export const PUBLIC_PROFILE_NOT_FOUND_MESSAGE = "Profile not found.";

/**
 * The ONE refusal for every non-blocked denial. Deliberately carries no
 * `details` and no reason: a stranger, an ended pair, a deleted account and a
 * missing profile must be indistinguishable to the caller.
 */
export function publicProfileNotFoundError(): BookApiError {
  return new BookApiError(404, PUBLIC_PROFILE_NOT_FOUND_CODE, PUBLIC_PROFILE_NOT_FOUND_MESSAGE);
}

export const INVALID_USER_ID_CODE = "invalid_user_id";

/**
 * Validate the `{userId}` path segment. Empty (or whitespace-only) and over
 * {@link SAFETY_USER_ID_MAX_LENGTH} characters are 400 `invalid_user_id`. The
 * id is trimmed, matching the moderation parsers, so a padded self id still
 * compares equal to the caller.
 */
export function parsePublicProfileUserId(value: unknown): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new BookApiError(400, INVALID_USER_ID_CODE, "userId is required.");
  }
  if (trimmed.length > SAFETY_USER_ID_MAX_LENGTH) {
    throw new BookApiError(
      400,
      INVALID_USER_ID_CODE,
      `userId must be at most ${SAFETY_USER_ID_MAX_LENGTH} characters.`
    );
  }
  return trimmed;
}

// ─── Access ──────────────────────────────────────────────────────────────────

/** Everything the access rule needs, read by the route before any decision. */
export type PublicProfileAccessFacts = {
  viewerId: string;
  targetId: string;
  /** `block-repo` `isBlockedEitherWay(viewer, target)`. */
  blockedEitherWay: boolean;
  /** The viewer's ACTIVE pair partner (`pair-repo` `getUserActivePair`), or null. */
  activePartnerId: string | null;
  /** The target's stored account status; null = no status row (an active account). */
  targetAccountStatus: AccountStatus | null;
  /** Whether the target has a profile item. */
  targetProfileExists: boolean;
};

export type PublicProfileAccessDecision = "allow" | "blocked" | "not_found";

/**
 * The access rule, in precedence order:
 *  1. a block in either direction → `blocked` (a self view is never blocked);
 *  2. the viewer is neither the target nor the target's active partner →
 *     `not_found` (covers strangers and ended pairs: an ended pair leaves no
 *     active row);
 *  3. the target account is deleted or deactivated → `not_found`;
 *  4. the target has no profile item → `not_found`;
 *  5. otherwise `allow`.
 */
export function decidePublicProfileAccess(
  facts: PublicProfileAccessFacts
): PublicProfileAccessDecision {
  const isSelf = facts.viewerId === facts.targetId;
  if (!isSelf && facts.blockedEitherWay) return "blocked";
  const isActivePartner = facts.activePartnerId !== null && facts.activePartnerId === facts.targetId;
  if (!isSelf && !isActivePartner) return "not_found";
  if (facts.targetAccountStatus === "deleted" || facts.targetAccountStatus === "deactivated") {
    return "not_found";
  }
  if (!facts.targetProfileExists) return "not_found";
  return "allow";
}

/** {@link decidePublicProfileAccess}, throwing the matching refusal. */
export function assertPublicProfileAccess(facts: PublicProfileAccessFacts): void {
  const decision = decidePublicProfileAccess(facts);
  if (decision === "blocked") throw blockRefusalError();
  if (decision === "not_found") throw publicProfileNotFoundError();
}

// ─── Visibility ──────────────────────────────────────────────────────────────

export type PublicProfileVisibility = {
  [Key in keyof PublicProfilePrivacySettings]-?: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Read the owner's toggles from their stored settings object. Each toggle is on
 * only when stored as exactly `true`; anything else (absent settings, absent
 * block, a malformed legacy value) is hidden.
 */
export function readPublicProfileVisibility(
  settings: Record<string, unknown> | null | undefined
): PublicProfileVisibility {
  const publicProfile = asRecord(asRecord(asRecord(settings)?.privacy)?.publicProfile);
  return {
    showStreak: publicProfile?.showStreak === true,
    showBooksFinished: publicProfile?.showBooksFinished === true,
  };
}

// ─── Projection ──────────────────────────────────────────────────────────────

export type PublicProfileProjectionInput = {
  targetId: string;
  /** The target's stored profile item (`user-profile-repo` shape). */
  profileItem: { profile: Record<string, unknown>; createdAt: string };
  visibility: PublicProfileVisibility;
  /** `tier-repo` `getCurrentTierName` (already `reader` when no tier row exists). */
  tier: unknown;
  /**
   * The stored streak row's `currentStreak`, or null when the route did not
   * read it (hidden) or the target has no streak row (unknown, not zero).
   */
  currentStreak: unknown;
  /**
   * `summarizeProgress(...).booksCompleted` for the target's stored rows, or
   * null when the route did not read it (hidden).
   */
  booksCompleted: number | null;
  /** Number of stored badge awards. */
  badgeCount: number;
};

function toTier(value: unknown): TierName {
  if (typeof value === "string" && (PUBLIC_PROFILE_TIERS as readonly string[]).includes(value)) {
    return value as TierName;
  }
  // A stored tier outside the enum is corrupt data. Refuse (500) rather than
  // show a tier the server cannot vouch for.
  throw new Error(`public profile: stored tier is not a known tier name`);
}

function toCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

function toDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Build the 200 body from an explicit allowlist. Nothing from the stored
 * profile is copied except `displayName`; email, real name, Cognito claims,
 * `avatarDataUrl`, location and settings can never reach the wire.
 */
export function buildPublicProfile(input: PublicProfileProjectionInput): PublicProfileResponse {
  const badgeCount = toCount(input.badgeCount);
  if (badgeCount === null) throw new Error("public profile: badgeCount must be a finite number");
  return {
    profile: {
      userId: input.targetId,
      displayName: toDisplayName(input.profileItem.profile.displayName),
      avatarUrl: null,
      avatarEmoji: null,
      tier: toTier(input.tier),
      currentStreak: input.visibility.showStreak ? toCount(input.currentStreak) : null,
      booksFinished: input.visibility.showBooksFinished ? toCount(input.booksCompleted) : null,
      equippedFrame: null,
      equippedTheme: null,
      badgeCount,
      joinedAt: input.profileItem.createdAt ? input.profileItem.createdAt : null,
    },
  };
}
