/**
 * Web notebook display rules (W1-BE-NOTEBOOK Invariant 16, red-team target R).
 *
 * `NotebookEntry.chapterNumber` is null for a book-level note (Ask-the-Book
 * "save to notebook") and for an unanchored capture, whose `bookId` and
 * `bookTitle` are null too. JSX renders null silently and TypeScript accepts a
 * `${null}` template, so neither typecheck nor the compiler catches
 * "Ch. null" or a `/chapter/null` link; these tests do.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  groupNotebookEntriesByBook,
  notebookEntryChapterLabel,
  notebookEntryHref,
} from "./notebook-entry-display";

const chapterNote = { bookId: "atomic-habits", bookTitle: "Atomic Habits", chapterNumber: 3 };
const bookLevelNote = { bookId: "atomic-habits", bookTitle: "Atomic Habits", chapterNumber: null };
const unanchoredCapture = { bookId: null, bookTitle: null, chapterNumber: null };

test("R: a chapterless entry renders no Ch. label and links to the book, not /chapter/null", () => {
  assert.equal(notebookEntryChapterLabel(bookLevelNote), null, "no chapter label for a book-level note");
  assert.equal(
    notebookEntryHref(bookLevelNote),
    "/book/library/atomic-habits",
    "a book-level note links to its book",
  );
  assert.ok(!String(notebookEntryHref(bookLevelNote)).includes("null"), "the link never contains null");
});

test("R: a chapter entry keeps its Ch. label and chapter link (chapter 0 included)", () => {
  assert.equal(notebookEntryChapterLabel(chapterNote), "Ch. 3", "chapter label");
  assert.equal(notebookEntryHref(chapterNote), "/book/library/atomic-habits/chapter/3", "chapter link");
  const intro = { ...chapterNote, chapterNumber: 0 };
  assert.equal(notebookEntryChapterLabel(intro), "Ch. 0", "chapter 0 is a real chapter");
  assert.equal(notebookEntryHref(intro), "/book/library/atomic-habits/chapter/0", "chapter 0 link");
});

test("R: the book id is URL-encoded in the link", () => {
  assert.equal(
    notebookEntryHref({ bookId: "a b/c", bookTitle: "x", chapterNumber: null }),
    "/book/library/a%20b%2Fc",
    "book id encoded",
  );
});

test("R: an entry without a book (unanchored capture) has no link and no chapter label", () => {
  assert.equal(notebookEntryHref(unanchoredCapture), null, "no link without a book");
  assert.equal(notebookEntryHref({ ...unanchoredCapture, bookId: "" }), null, "a blank book id never links");
  assert.equal(notebookEntryChapterLabel(unanchoredCapture), null, "no chapter label");
});

test("R: entries without a book group under an honest heading, never an empty or null title", () => {
  const groups = groupNotebookEntriesByBook([chapterNote, unanchoredCapture, bookLevelNote]);
  assert.equal(groups.length, 2, "one group per book, plus one for entries without a book");
  const [book, none] = groups;
  assert.ok(book && none, "both groups exist");
  assert.equal(book.bookTitle, "Atomic Habits", "book group title");
  assert.equal(book.entries.length, 2, "the chapter and book-level notes share the book group");
  assert.equal(none.bookTitle, "Not linked to a book", "an honest heading for unanchored entries");
  assert.notEqual(none.key, book.key, "the unanchored group key never collides with a book");
  assert.equal(none.entries.length, 1, "the capture is in its own group");
});

test("R: a book group falls back to the book id when the title is null", () => {
  const [group] = groupNotebookEntriesByBook([{ bookId: "deep-work", bookTitle: null, chapterNumber: 1 }]);
  assert.equal(group?.bookTitle, "deep-work", "title falls back to the book id");
});
