/**
 * Titles whose cover rights are on file. The catalog answers carry a
 * `coverImage` for these ids only; for every other title a client draws its own
 * cover. An id may be here only when its row in docs/legal/CONTENT-RIGHTS.md has
 * a cleared status and names the evidence (tests/content-rights-register.test.ts).
 */
export const CLEARED_COVER_BOOK_IDS: readonly string[] = [];

export function clearedCoverImage(
  bookId: string,
  coverImage: string | undefined,
  cleared: readonly string[] = CLEARED_COVER_BOOK_IDS
): string | undefined {
  return cleared.includes(bookId) ? coverImage : undefined;
}
