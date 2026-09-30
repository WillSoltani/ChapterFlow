// Pure, DynamoDB-free decision seam for the first-book-start progress-init path.
// This is the *-core seam so the init logic can be unit-tested without reaching real
// DynamoDB (ensure-book-started.ts imports `server-only` + the AWS client at module
// load and can't be imported under `tsx --test`).
//
// THE PROBLEM these guard (A10): ensureUserBookStarted seeds a missing BOOK_PROGRESS
// row via createProgressIfMissing (a PutCommand), then immediately re-reads it via
// getUserProgress to obtain the authoritative row. That re-read was an *eventually
// consistent* GetCommand, so DynamoDB can legitimately return null for the item we
// just wrote. The caller then threw `BookApiError(500, "progress_init_failed")` — a
// hard 500 on the very first book-start (and every quiz-submit calls
// ensureUserBookStarted first, so the failure window also bites mid-read).
//
// FIX (two layers, both represented here):
//  1. The re-read is made STRONGLY consistent (ConsistentRead) so a successful create
//     is guaranteed to be visible — see getUserProgress(..., { consistentRead }).
//  2. Even if the read still comes back null (e.g. createProgressIfMissing swallowed a
//     ConditionalCheckFailed because a *concurrent* writer created the row, or a read
//     blip), we already hold a fully-valid in-memory seed for the row that now exists.
//     resolveSeededProgress prefers the freshly-read authoritative row when present and
//     otherwise falls back to the seed — it NEVER returns null, so the 500 is gone.

import { BookApiError } from "./errors";
import type { BookUserProgress } from "./types";

/**
 * Decide the authoritative progress row after a seed write + (post-create) re-read.
 *
 * `readBack` is the result of the strongly-consistent getUserProgress issued right
 * after createProgressIfMissing. `seed` is the in-memory row that was just written
 * (or that a concurrent writer's create made exist). Because createProgressIfMissing
 * only ever no-ops on an already-existing row, the row is guaranteed to exist after
 * the call regardless of whether the read surfaced it — so we can always return a
 * non-null row and must never throw progress_init_failed here.
 *
 * Preference order:
 *  - `readBack` when present: it's the authoritative stored row (and, on a concurrent
 *    create, it may already carry real progress the seed doesn't have).
 *  - otherwise `seed`: the exact item we attempted to write; safe to use because the
 *    downstream interaction "touch" is a field-scoped conditional Update keyed only by
 *    PK/SK, not a full-object Put, so it won't clobber a concurrent row.
 */
export function resolveSeededProgress(
  readBack: BookUserProgress | null,
  seed: BookUserProgress
): BookUserProgress {
  return readBack ?? seed;
}

// ── Read-only access for `?prefetch=1` (W1-BE-NOTEBOOK; CR2-…-05) ─────────────
//
// Chapter and quiz GETs normally run ensureUserBookStarted, which moves the
// reading cursor, stamps lastOpenedAt/lastActiveAt, may reserve a free-book
// slot, awards first-book points and activates referrals. Background prefetch
// and offline downloads must not record reading the user never did, so
// `?prefetch=1` skips that call and asks this pure decision instead. It grants
// content only where the default mode would grant it WITHOUT writing, and it
// has no branch that reserves, pays or answers 402.

/** What the thin reader (`assertReadOnlyBookAccess`) loads; nothing else. */
export type ReadOnlyBookAccessInput = {
  bookId: string;
  chapterNumber: number;
  catalog: { status?: string | undefined; currentPublishedVersion?: number | null | undefined } | null;
  /** Whether the catalog's current published version row exists. */
  versionExists: boolean;
  entitlement: { plan: "FREE" | "PRO"; unlockedBookIds: readonly string[] } | null;
  progress: { unlockedThroughChapterNumber: number } | null;
};

export type ReadOnlyBookAccessRefusalCode =
  | "book_not_found"
  | "book_version_not_found"
  | "book_not_started"
  | "book_not_unlocked"
  | "chapter_locked";

export type ReadOnlyBookAccessDecision =
  | { kind: "granted" }
  | { kind: "refused"; status: 403 | 404; code: ReadOnlyBookAccessRefusalCode; message: string };

function refuse(
  status: 403 | 404,
  code: ReadOnlyBookAccessRefusalCode,
  message: string,
): ReadOnlyBookAccessDecision {
  return { kind: "refused", status, code, message };
}

/**
 * Decide, without any write, whether a prefetch may read this chapter.
 *
 * - Unpublished (no catalog row, not PUBLISHED, or no published version) →
 *   404 `book_not_found`; a published pointer to a missing version → 404
 *   `book_version_not_found` (both exactly as ensureUserBookStarted answers).
 * - No progress row → 403 `book_not_started` (the default mode would create it).
 * - FREE plan (or no entitlement row, which the default mode treats as FREE)
 *   and the book not in `unlockedBookIds` → 403 `book_not_unlocked` (the
 *   default mode would reserve a slot or answer 402).
 * - Chapter beyond `unlockedThroughChapterNumber` → 403 `chapter_locked`
 *   (the default mode's interaction touch never raises the unlock).
 */
export function decideReadOnlyBookAccess(input: ReadOnlyBookAccessInput): ReadOnlyBookAccessDecision {
  const { catalog } = input;
  if (!catalog || catalog.status !== "PUBLISHED" || !catalog.currentPublishedVersion) {
    return refuse(404, "book_not_found", "Book is not available.");
  }
  if (!input.versionExists) {
    return refuse(404, "book_version_not_found", "Book version is missing.");
  }
  if (!input.progress) {
    return refuse(403, "book_not_started", "Open this book before downloading its chapters.");
  }
  const plan = input.entitlement?.plan ?? "FREE";
  const unlocked = input.entitlement?.unlockedBookIds.includes(input.bookId) ?? false;
  if (plan === "FREE" && !unlocked) {
    return refuse(403, "book_not_unlocked", "Unlock this book before downloading its chapters.");
  }
  if (input.chapterNumber > input.progress.unlockedThroughChapterNumber) {
    return refuse(403, "chapter_locked", "This chapter is locked.");
  }
  return { kind: "granted" };
}

/**
 * Parse the `prefetch` query values (`url.searchParams.getAll("prefetch")`).
 * `1`/`true` select prefetch; absent, `0` and `false` select the default mode.
 * Any other value, or the parameter given more than once, answers 400
 * `invalid_input`, so a typo can never silently fall back to a recording read.
 */
export function parsePrefetchMode(values: readonly string[]): boolean {
  if (values.length === 0) return false;
  if (values.length === 1) {
    const value = values[0];
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
  }
  throw new BookApiError(
    400,
    "invalid_input",
    "prefetch must be given once as 1, true, 0 or false.",
  );
}
