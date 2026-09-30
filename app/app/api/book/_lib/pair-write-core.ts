/**
 * Reading-partner write logic (Feature #7) — pure, dependency-free core.
 *
 * Extracted from `pair-repo.ts` so the singleton/atomicity invariants can be
 * unit-tested without importing the `server-only`-guarded repo (which throws at
 * test import). Owns the DynamoDB key shape and the TransactWrite item shapes for
 * accepting and ending a pair; the repo wraps these with the AWS SDK calls.
 *
 * Two invariants this module exists to keep honest:
 *
 *  (H6) A user can have AT MOST ONE active partner. The active pair lives at a
 *       single FIXED SK per user (`PAIR#ACTIVE`), not at a partner-specific SK.
 *       The accept Put guards on `attribute_not_exists(SK)`, so a second
 *       concurrent accept (even with a DIFFERENT partner) fails the condition and
 *       the whole transaction cancels — the singleton is enforced at the item
 *       level, atomically, not by a non-atomic pre-read.
 *
 *  (H7) Ending a pair must NOT permanently block the same two users from
 *       re-pairing. `deletePair` DELETES the `PAIR#ACTIVE` marker (and records an
 *       immutable ended-history row under a distinct SK for the audit trail), so
 *       a later accept can write a fresh `PAIR#ACTIVE` without colliding with a
 *       stale soft-deleted row.
 */
import { bookUserPk, pairActiveSk, pairHistorySk, pairNudgeSk } from "./keys";

export type PairSide = {
  userId: string;
  partnerId: string;
  pairedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type DdbPutItem = Record<string, unknown> & { PK: string; SK: string; entity: string };

/**
 * The active-pair item for one side of a pair. Both sides share the SAME fixed
 * SK (`PAIR#ACTIVE`) in their own partition, so each user can hold at most one.
 * `status` is forced to "active" — an active-pair row by definition.
 */
export function buildActivePairItem(side: PairSide): DdbPutItem {
  return {
    PK: bookUserPk(side.userId),
    SK: pairActiveSk(),
    entity: "BOOK_USER_PAIR",
    userId: side.userId,
    partnerId: side.partnerId,
    pairedAt: side.pairedAt,
    status: "active",
    createdAt: side.createdAt,
    updatedAt: side.updatedAt,
  };
}

/**
 * An immutable ended-pair history row, written when a pair is dissolved. Keyed by
 * (partnerId, endedAt) so repeated pairings with the same partner each leave a
 * distinct audit row and NONE of them sit on `PAIR#ACTIVE` (which must stay free
 * for re-pairing). Lives in the user's own partition so account-erasure's
 * partition sweep removes it.
 */
export function buildEndedPairHistoryItem(input: {
  userId: string;
  partnerId: string;
  pairedAt: string;
  createdAt: string;
  endedAt: string;
}): DdbPutItem {
  return {
    PK: bookUserPk(input.userId),
    SK: pairHistorySk(input.partnerId, input.endedAt),
    entity: "BOOK_USER_PAIR_HISTORY",
    userId: input.userId,
    partnerId: input.partnerId,
    pairedAt: input.pairedAt,
    status: "ended",
    createdAt: input.createdAt,
    endedAt: input.endedAt,
    updatedAt: input.endedAt,
  };
}

/**
 * ConditionExpression for an accept Put: the active-pair slot must be empty. This
 * is the H6 singleton guard — `attribute_not_exists(SK)` on the FIXED `PAIR#ACTIVE`
 * SK rejects any second active pair for the same user, regardless of partner.
 */
export const ACCEPT_PAIR_CONDITION = "attribute_not_exists(SK)";

/**
 * The per-day nudge-dedup marker's KEY ONLY (no item body) — shared between the
 * write (`buildNudgeDedupItem`, below) and the release
 * (`pair-repo.releaseNudgeSent`), so a release can never target a different row
 * than the one the matching claim wrote: both derive the same (PK, SK) from the
 * same (userId, partnerId, dayKey) through this one function
 * (CR1-ungated-branch-review-11). `dayKey` is a YYYY-MM-DD UTC day string; the
 * caller carries the SAME dayKey the claim returned through to the release
 * rather than recomputing "today", which could roll over at UTC midnight
 * between the two calls.
 */
export function buildNudgeDedupKey(input: {
  userId: string;
  partnerId: string;
  dayKey: string;
}): { PK: string; SK: string } {
  return {
    PK: bookUserPk(input.userId),
    SK: pairNudgeSk(input.partnerId, input.dayKey),
  };
}

/**
 * The per-day nudge-dedup marker. Keyed by (partnerId, dayKey) in the nudging
 * user's own partition, so it bounds nudges to one-per-partner-per-day and is
 * reaped by account-erasure's partition sweep + a short TTL. `dayKey` is a
 * YYYY-MM-DD UTC day string.
 */
export function buildNudgeDedupItem(input: {
  userId: string;
  partnerId: string;
  dayKey: string;
  createdAt: string;
  ttl: number;
}): DdbPutItem & { ttl: number } {
  return {
    ...buildNudgeDedupKey(input),
    entity: "NUDGE_DEDUP",
    createdAt: input.createdAt,
    ttl: input.ttl,
  };
}

/**
 * ConditionExpression for the nudge-dedup Put: the per-day marker must not already
 * exist. This is the daily-cap guard (H15) — making the cap an ATOMIC conditional
 * write rather than a non-atomic check-then-write, so two concurrent nudges to the
 * same partner can't both win the slot and double-notify them. `attribute_not_exists(SK)`
 * fails on the second writer, who is then treated as the rate-limited case.
 */
export const NUDGE_DEDUP_CONDITION = "attribute_not_exists(SK)";
