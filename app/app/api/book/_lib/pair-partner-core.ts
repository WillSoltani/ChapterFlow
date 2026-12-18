/**
 * pair-partner-core.ts — the reading-partner summary for GET /book/me/pairs
 * (W2-BE-WEB-LEGAL stage 4: V1-02, V1-03; OD-33).
 *
 * Pure: no `server-only`, no storage. `pair-repo.getActivePairWithPartner`
 * passes in readers bound to the partner's id.
 *
 * The orchestrator's shared contract (V1-02 backend, V1-05 iOS):
 *  - `visibility` is the PARTNER's `settings.privacy.publicProfile` toggles,
 *    read with {@link readPublicProfileVisibility}. A missing setting is false.
 *  - A hidden value is `null` with its flag `false`, and it is not read at all
 *    (as `users/[userId]/profile/route.ts` does for the public profile).
 *  - A visible value whose read failed is `null` with its flag `true`: unknown,
 *    never a fabricated 0.
 *  - `lastActiveDate` is a streak signal and follows `showStreak`.
 *  - If the toggles themselves cannot be read, nothing private is read; the
 *    values are `null` with both flags `true` (unknown, not "hidden by your
 *    partner", which the server cannot claim without the setting).
 */
import { readPublicProfileVisibility, type PublicProfileVisibility } from "./public-profile-core";
import type { BookUserProgress } from "./types";

export type PairPartnerVisibility = PublicProfileVisibility;

/**
 * A PII-safe summary of a reading partner for the accountability UI: never the
 * partner's email, user id, or the titles of the books they're reading.
 */
export type PairPartnerSummary = {
  /** The partner's chosen display name only; null if they never set one (or it could not be read). */
  displayName: string | null;
  /** null when hidden (`visibility.showStreak` false) or when the streak read failed (flag true). */
  currentStreak: number | null;
  /** null when hidden (`visibility.showBooksFinished` false) or when the progress read failed (flag true). */
  booksInProgress: number | null;
  /** Coarse last-active day (YYYY-MM-DD); follows `showStreak`; null if hidden, unread or never active. */
  lastActiveDate: string | null;
  visibility: PairPartnerVisibility;
};

export type PairPartnerReaders = {
  /** The partner's stored settings object (`BookUserSettingsItem.settings`), or null/undefined if none. */
  readSettings: () => Promise<Record<string, unknown> | null | undefined>;
  readDisplayName: () => Promise<string | null>;
  readStreak: () => Promise<{ currentStreak: number; lastActiveDate: string | null }>;
  listProgress: () => Promise<BookUserProgress[]>;
  /** bookId -> published chapter count; best-effort (a failure falls back to the heuristic). */
  loadChapterCounts: () => Promise<Map<string, number>>;
};

/**
 * Canonical in-progress predicate: started (completed > 0) AND not yet completed.
 * With the book's real chapterCount, completed === completedChapters.length >=
 * total (matches statusFromCounts / summarizeProgress and handles out-of-order
 * completion). When the count is unknown, fall back to summarizeProgress's
 * currentChapterNumber heuristic.
 */
export function isBookInProgress(p: BookUserProgress, totalChapters: number | undefined): boolean {
  const completed = p.completedChapters.length;
  if (completed <= 0) return false;
  if (totalChapters !== undefined) {
    return completed < totalChapters;
  }
  return p.currentChapterNumber > completed;
}

/**
 * "In progress" must mean started-with-real-activity AND not yet completed, to
 * match the app's canonical classifier. Counting bare PROGRESS records would
 * inflate the number with books the partner merely opened. Returns null when the
 * progress read fails; a catalog failure keeps the per-record heuristic.
 */
async function countBooksInProgress(readers: PairPartnerReaders): Promise<number | null> {
  const [progress, chapterCounts] = await Promise.all([
    readers.listProgress().then(
      (rows) => rows,
      () => null,
    ),
    readers.loadChapterCounts().catch(() => new Map<string, number>()),
  ]);
  if (progress === null) return null;
  return progress.filter((p) => isBookInProgress(p, chapterCounts.get(p.bookId))).length;
}

export async function buildPairPartnerSummary(
  readers: PairPartnerReaders,
): Promise<PairPartnerSummary> {
  const displayNamePromise = readers.readDisplayName().catch(() => null);

  let settings: Record<string, unknown> | null | undefined;
  try {
    settings = await readers.readSettings();
  } catch {
    return {
      displayName: await displayNamePromise,
      currentStreak: null,
      booksInProgress: null,
      lastActiveDate: null,
      visibility: { showStreak: true, showBooksFinished: true },
    };
  }

  const visibility = readPublicProfileVisibility(settings);
  const [displayName, streak, booksInProgress] = await Promise.all([
    displayNamePromise,
    visibility.showStreak ? readers.readStreak().catch(() => null) : Promise.resolve(null),
    visibility.showBooksFinished ? countBooksInProgress(readers) : Promise.resolve(null),
  ]);

  return {
    displayName,
    currentStreak: streak?.currentStreak ?? null,
    booksInProgress,
    lastActiveDate: streak?.lastActiveDate ?? null,
    visibility,
  };
}
