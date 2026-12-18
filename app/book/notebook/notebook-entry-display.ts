import type { NotebookEntry } from "@/app/app/api/book/_lib/types";

/**
 * Pure display rules for the web notebook page (W1-BE-NOTEBOOK, Invariant 16).
 *
 * Since W1-BE-NOTEBOOK, `NotebookEntry.chapterNumber` is null for a book-level
 * note (Ask-the-Book "save to notebook"), and `bookId`, `bookTitle` and
 * `chapterNumber` are all null for an unanchored Share/Action capture. JSX
 * renders null silently and a `${null}` template type-checks, so these rules
 * live here, under test, instead of inline in NotebookClient.tsx.
 */

type DisplayFields = Pick<NotebookEntry, "bookId" | "bookTitle" | "chapterNumber">;

/** Heading for entries that belong to no book (unanchored captures). */
export const NOTEBOOK_NO_BOOK_TITLE = "Not linked to a book";

function hasChapter(entry: DisplayFields): entry is DisplayFields & { chapterNumber: number } {
  return typeof entry.chapterNumber === "number" && Number.isInteger(entry.chapterNumber);
}

/**
 * Where an entry links: its chapter when it has one, its book for a book-level
 * entry, and nowhere without a book (a blank id would 404).
 */
export function notebookEntryHref(entry: DisplayFields): string | null {
  if (!entry.bookId) return null;
  const book = `/book/library/${encodeURIComponent(entry.bookId)}`;
  return hasChapter(entry) ? `${book}/chapter/${entry.chapterNumber}` : book;
}

/** "Ch. <n>" for a chapter entry; null (render nothing) for a chapterless one. */
export function notebookEntryChapterLabel(entry: DisplayFields): string | null {
  return hasChapter(entry) ? `Ch. ${entry.chapterNumber}` : null;
}

export type NotebookBookGroup<T extends DisplayFields> = {
  /** The book id, or "" for entries without a book (a book id is never blank). */
  key: string;
  bookTitle: string;
  entries: T[];
};

/**
 * Group entries by book, in first-seen order. A null title falls back to the
 * book id; entries without a book share one group under an honest heading.
 */
export function groupNotebookEntriesByBook<T extends DisplayFields>(
  entries: readonly T[],
): NotebookBookGroup<T>[] {
  const map = new Map<string, NotebookBookGroup<T>>();
  for (const entry of entries) {
    const key = entry.bookId || "";
    const group = map.get(key) ?? {
      key,
      bookTitle: key ? (entry.bookTitle || key) : NOTEBOOK_NO_BOOK_TITLE,
      entries: [],
    };
    group.entries.push(entry);
    map.set(key, group);
  }
  return Array.from(map.values());
}
