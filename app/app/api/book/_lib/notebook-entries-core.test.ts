import { test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "./errors";
import { InMemoryIdempotencyStore } from "./idempotency-core";
import {
  NOTEBOOK_CAPTURE_MAX_TEXT_BYTES,
  applyNoteUpdate,
  buildFirstClassNotebookEntries,
  buildNotebookEntryItem,
  classifyNotebookEntryId,
  executeNotebookEntryCreate,
  filterNotebookEntries,
  notebookEntryItemToNotebookEntry,
  parseBookmarkCreateInput,
  parseCaptureCreateInput,
  parseNotebookCreateInput,
  parseNotebookIncludes,
  parseNoteCreateInput,
  parseNoteUpdateInput,
  rowToNotebookEntryItem,
  runNotebookEntryCreate,
  type NotebookEntryCreateStore,
} from "./notebook-entries-core";
import { buildChapterStateNotebookEntries } from "./notebook-entries";
import { highlightItemToNotebookEntry } from "./notebook-highlights-core";
import {
  NOTEBOOK_ENTRY_SK_PREFIX,
  notebookBookmarkUniqueSk,
  notebookCaptureSk,
  notebookEntrySk,
} from "./keys";
import type { BookUserNotebookEntryItem, HighlightAnchor, NotebookEntry } from "./types";

/**
 * Every assert.ok here carries an explicit message: without one, Node 20 builds
 * the failure message by re-parsing the (transpiled) source line, which can spin
 * at 100% CPU under tsx, so a regression would hang the lane instead of failing.
 *
 * W1-BE-NOTEBOOK stage 1 (CL-047, CL-100): the pure data layer behind first-class
 * notebook notes, bookmarks and unanchored Share/Action captures. Every test here
 * was written first and recorded failing at base 3cd307a6a (the module did not
 * exist; POST /book/me/notebook only created highlights).
 */

const UUID_A = "6f1c2a4e-2b1d-4c0e-9d7a-1f2e3d4c5b6a";
const UUID_B = "0b7e1f7c-3a8d-4e3a-9c55-2d8f7e6a1b90";
const CAPTURE_ID = "D3A1C0B2-9F8E-4D7C-8B6A-5F4E3D2C1B0A"; // Swift UUID().uuidString is upper-case
const T0 = "2026-10-01T12:00:00.000Z";
const T1 = "2026-10-02T08:00:00.000Z";

const ANCHOR: HighlightAnchor = {
  variant: "standard",
  tone: "direct",
  blockType: "paragraph",
  blockIndex: 2,
  startChar: 10,
  endChar: 42,
};

function expectApiError(fn: () => unknown, status: number, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof BookApiError, `expected BookApiError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return true;
  });
}

function noteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "note",
    bookId: "atomic-habits",
    chapterNumber: 3,
    content: "Make the cue obvious.",
    tags: ["ai-answer"],
    snippet: "The cue triggers the brain",
    color: "yellow",
    anchor: { ...ANCHOR },
    bookTitle: "Atomic Habits",
    chapterTitle: "The Habit Loop",
    ...overrides,
  };
}

function captureBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "capture",
    captureId: CAPTURE_ID,
    kind: "text",
    content: "A line I shared from Safari.",
    capturedAt: "2026-10-01T11:58:00.000Z",
    ...overrides,
  };
}

/** In-memory stand-in for notebook-entry-repo's create store, keyed like DynamoDB. */
function makeEntryStore() {
  const rows = new Map<string, BookUserNotebookEntryItem>();
  const bookmarkKeys = new Map<string, string>(); // uniqueness SK -> entry SK
  let writes = 0;
  const store: NotebookEntryCreateStore = {
    async insertNote(item) {
      const sk = notebookEntrySk(item.entryType, item.entryId);
      if (rows.has(sk)) throw new Error("conditional check failed");
      rows.set(sk, item);
      writes += 1;
      return item;
    },
    async insertBookmark(item) {
      const key = notebookBookmarkUniqueSk(item.bookId as string, item.chapterNumber as number);
      const existingSk = bookmarkKeys.get(key);
      if (existingSk) return { created: false, item: rows.get(existingSk)! };
      const sk = notebookEntrySk(item.entryType, item.entryId);
      bookmarkKeys.set(key, sk);
      rows.set(sk, item);
      writes += 1;
      return { created: true, item };
    },
    async insertCapture(item) {
      const sk = notebookCaptureSk(item.entryId);
      const existing = rows.get(sk);
      if (existing) return { created: false, item: existing };
      rows.set(sk, item);
      writes += 1;
      return { created: true, item };
    },
  };
  return {
    store,
    rows,
    get writes() {
      return writes;
    },
  };
}

function seqIds(...ids: string[]): () => string {
  let i = 0;
  return () => {
    const id = ids[i];
    i += 1;
    if (!id) throw new Error("mintId called more times than expected");
    return id;
  };
}

// ── Keys ──────────────────────────────────────────────────────────────────────

test("keys: first-class entry, bookmark-uniqueness and capture SKs are deterministic and distinct from highlight rows", () => {
  assert.equal(notebookEntrySk("note", UUID_A), `NOTEBOOK_ENTRY#note#${UUID_A}`);
  assert.ok(
    notebookEntrySk("bookmark", UUID_A).startsWith(NOTEBOOK_ENTRY_SK_PREFIX),
    "every first-class entry SK is under NOTEBOOK_ENTRY_SK_PREFIX",
  );
  assert.equal(notebookCaptureSk(CAPTURE_ID), notebookEntrySk("capture", CAPTURE_ID));
  assert.equal(
    notebookBookmarkUniqueSk("atomic-habits", 3),
    notebookBookmarkUniqueSk("atomic-habits", 3),
    "the bookmark uniqueness SK is a pure function of (bookId, chapterNumber)",
  );
  assert.notEqual(notebookBookmarkUniqueSk("atomic-habits", 3), notebookBookmarkUniqueSk("atomic-habits", 4));
  assert.notEqual(notebookBookmarkUniqueSk("atomic-habits", 3), notebookBookmarkUniqueSk("deep-work", 3));
  // The uniqueness marker must never be listed as an entry row.
  assert.ok(
    !notebookBookmarkUniqueSk("atomic-habits", 3).startsWith(NOTEBOOK_ENTRY_SK_PREFIX),
    "a bookmark uniqueness marker is never listed as an entry row",
  );
  assert.ok(!NOTEBOOK_ENTRY_SK_PREFIX.startsWith("HIGHLIGHT#"), "entry rows never collide with highlight rows");
});

// ── A. Note create validation and projection ─────────────────────────────────

test("note create accepts content with null or integer chapterNumber and projects id note:<uuid>, mutable true", async () => {
  const chaptered = parseNoteCreateInput(noteBody());
  assert.equal(chaptered.type, "note");
  assert.equal(chaptered.chapterNumber, 3);
  assert.deepEqual(chaptered.tags, ["ai-answer"]);

  const bookLevel = parseNoteCreateInput(noteBody({ chapterNumber: null, chapterTitle: undefined }));
  assert.equal(bookLevel.chapterNumber, null);
  const absent = noteBody();
  delete absent.chapterNumber;
  assert.equal(parseNoteCreateInput(absent).chapterNumber, null);
  assert.equal(parseNoteCreateInput(noteBody({ chapterNumber: 0 })).chapterNumber, 0);

  const mem = makeEntryStore();
  const result = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input: chaptered,
    mintId: seqIds(UUID_A),
    now: () => T0,
  });
  assert.equal(result.status, 201);
  assert.deepEqual(result.body.entry, {
    id: `note:${UUID_A}`,
    type: "note",
    bookId: "atomic-habits",
    bookTitle: "Atomic Habits",
    chapterNumber: 3,
    chapterTitle: "The Habit Loop",
    content: "Make the cue obvious.",
    tags: ["ai-answer"],
    createdAt: T0,
    updatedAt: T0,
    snippet: "The cue triggers the brain",
    color: "yellow",
    anchor: ANCHOR,
    mutable: true,
  });
  assert.equal(mem.writes, 1);

  const bookLevelResult = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input: parseNoteCreateInput({ type: "note", bookId: "atomic-habits", content: "Whole-book thought." }),
    mintId: seqIds(UUID_B),
    now: () => T0,
  });
  const entry = bookLevelResult.body.entry;
  assert.equal(entry.id, `note:${UUID_B}`);
  assert.equal(entry.chapterNumber, null);
  assert.equal(entry.chapterTitle, null, "a book-level note carries chapterTitle null, never 'Chapter null'");
  assert.equal(entry.bookTitle, "atomic-habits", "bookTitle defaults to bookId (highlight convention)");
  assert.equal(entry.mutable, true);
  // Absent optional fields are omitted, not null.
  assert.ok(!("snippet" in entry), "an absent snippet is omitted");
  assert.ok(!("color" in entry), "an absent color is omitted");
  assert.ok(!("anchor" in entry), "an absent anchor is omitted");
});

test("note create validation: content bounds, chapterNumber, tags, snippet clip, anchor, color, titles", () => {
  expectApiError(() => parseNoteCreateInput(noteBody({ content: "   " })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ content: undefined })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ content: 42 })), 400, "invalid_input");
  // CHAPTER_NOTES_MAX_CHARS = 20000 is accepted; one more is refused.
  assert.equal(parseNoteCreateInput(noteBody({ content: "x".repeat(20000) })).content.length, 20000);
  expectApiError(() => parseNoteCreateInput(noteBody({ content: "x".repeat(20001) })), 400, "invalid_input");

  expectApiError(() => parseNoteCreateInput(noteBody({ bookId: undefined })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ bookId: "b".repeat(121) })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ chapterNumber: -1 })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ chapterNumber: 2.5 })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ chapterNumber: "3" })), 400, "invalid_input");

  // tags: trimmed, deduplicated, each ≤50, at most 20.
  assert.deepEqual(
    parseNoteCreateInput(noteBody({ tags: ["  a ", "a", "b"] })).tags,
    ["a", "b"],
  );
  assert.deepEqual(parseNoteCreateInput(noteBody({ tags: undefined })).tags, []);
  expectApiError(() => parseNoteCreateInput(noteBody({ tags: "a" })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ tags: [" "] })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ tags: [7] })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ tags: ["t".repeat(51)] })), 400, "invalid_input");
  assert.equal(parseNoteCreateInput(noteBody({ tags: ["t".repeat(50)] })).tags.length, 1);
  const twenty = Array.from({ length: 20 }, (_, i) => `tag-${i}`);
  assert.equal(parseNoteCreateInput(noteBody({ tags: twenty })).tags.length, 20);
  expectApiError(() => parseNoteCreateInput(noteBody({ tags: [...twenty, "tag-20"] })), 400, "invalid_input");

  // snippet trimmed and clipped to 500 (never rejected for length).
  assert.equal(parseNoteCreateInput(noteBody({ snippet: `  ${"s".repeat(600)}  ` })).snippet!.length, 500);
  // anchor follows the highlight shape rules.
  expectApiError(() => parseNoteCreateInput(noteBody({ anchor: { ...ANCHOR, blockIndex: -1 } })), 400, "invalid_anchor");
  expectApiError(() => parseNoteCreateInput(noteBody({ anchor: "p2" })), 400, "invalid_anchor");
  // color from the highlight set.
  expectApiError(() => parseNoteCreateInput(noteBody({ color: "purple" })), 400, "invalid_input");
  // titles ≤300.
  expectApiError(() => parseNoteCreateInput(noteBody({ bookTitle: "t".repeat(301) })), 400, "invalid_input");
  expectApiError(() => parseNoteCreateInput(noteBody({ chapterTitle: "t".repeat(301) })), 400, "invalid_input");
});

// ── Create type dispatch (the pure half of red-team B) ───────────────────────

test("parseNotebookCreateInput dispatches note/bookmark/capture, keeps highlight (and no type) on the highlight parser, refuses every other type", () => {
  assert.equal(parseNotebookCreateInput(noteBody()).type, "note");
  assert.equal(
    parseNotebookCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: 3 }).type,
    "bookmark",
  );
  assert.equal(parseNotebookCreateInput(captureBody()).type, "capture");

  const highlightBody = {
    bookId: "atomic-habits",
    chapterNumber: 3,
    color: "yellow",
    snippet: "A span.",
    anchor: { ...ANCHOR },
  };
  const noType = parseNotebookCreateInput(highlightBody);
  assert.equal(noType.type, "highlight");
  assert.equal(parseNotebookCreateInput({ ...highlightBody, type: "highlight" }).type, "highlight");
  // A highlight body still goes through the unchanged highlight validation.
  expectApiError(() => parseNotebookCreateInput({ ...highlightBody, snippet: "" }), 400, "invalid_input");

  for (const type of ["commitment", "reflection", "Note", "", "unknown", 7, null]) {
    expectApiError(() => parseNotebookCreateInput({ ...noteBody(), type }), 400, "unsupported_type");
  }
});

// ── F. Bookmark uniqueness ────────────────────────────────────────────────────

test("second bookmark create for the same (bookId, chapterNumber) returns 200 with the first entry's id and stores one row", async () => {
  const mem = makeEntryStore();
  const input = parseBookmarkCreateInput({
    type: "bookmark",
    bookId: "atomic-habits",
    chapterNumber: 3,
    snippet: "Where I stopped.",
  });

  const first = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input,
    mintId: seqIds(UUID_A),
    now: () => T0,
  });
  const second = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input,
    mintId: seqIds(UUID_B),
    now: () => T1,
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200, "an existing bookmark answers 200, not a second 201");
  assert.equal(second.body.entry.id, `bookmark:${UUID_A}`);
  assert.deepEqual(second.body.entry, first.body.entry, "the existing entry is returned unchanged");
  assert.equal(mem.rows.size, 1, "exactly one bookmark row is stored");
  assert.equal(mem.writes, 1);

  // A bookmark on another chapter is a separate row.
  const other = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input: { ...input, chapterNumber: 4 },
    mintId: seqIds(UUID_B),
    now: () => T1,
  });
  assert.equal(other.status, 201);
  assert.equal(mem.rows.size, 2);
});

test("bookmark create requires bookId and an integer chapterNumber; projection content is the snippet or ''", () => {
  expectApiError(() => parseBookmarkCreateInput({ type: "bookmark", chapterNumber: 3 }), 400, "invalid_input");
  expectApiError(() => parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits" }), 400, "invalid_input");
  expectApiError(
    () => parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: null }),
    400,
    "invalid_input",
  );
  expectApiError(
    () => parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: 1.5 }),
    400,
    "invalid_input",
  );
  expectApiError(
    () =>
      parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: 1, anchor: {} }),
    400,
    "invalid_anchor",
  );

  const bare = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem(
      "user-1",
      parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: 5 }),
      { entryId: UUID_A, now: T0 },
    ),
  );
  assert.deepEqual(bare, {
    id: `bookmark:${UUID_A}`,
    type: "bookmark",
    bookId: "atomic-habits",
    bookTitle: "atomic-habits",
    chapterNumber: 5,
    chapterTitle: "Chapter 5",
    content: "",
    tags: [],
    createdAt: T0,
    updatedAt: T0,
    mutable: true,
  });

  const withSnippet = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem(
      "user-1",
      parseBookmarkCreateInput({
        type: "bookmark",
        bookId: "atomic-habits",
        chapterNumber: 5,
        snippet: " Here. ",
        anchor: { ...ANCHOR },
      }),
      { entryId: UUID_A, now: T0 },
    ),
  );
  assert.equal(withSnippet.content, "Here.");
  assert.equal(withSnippet.snippet, "Here.");
  assert.deepEqual(withSnippet.anchor, ANCHOR);
});

// ── H. Capture idempotency and size bound ────────────────────────────────────

test("repeat capture with the same captureId returns 200 and the stored entry unchanged; a 64 KiB extension-sized capture is accepted; >128 KiB text → 400 capture_too_large", async () => {
  const mem = makeEntryStore();
  const first = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input: parseCaptureCreateInput(captureBody()),
    mintId: () => {
      throw new Error("a capture id is the extension-minted captureId, never a server mint");
    },
    now: () => T0,
  });
  assert.equal(first.status, 201);
  assert.deepEqual(first.body.entry, {
    id: `capture:${CAPTURE_ID}`,
    type: "capture",
    bookId: null,
    bookTitle: null,
    chapterNumber: null,
    chapterTitle: null,
    content: "A line I shared from Safari.",
    tags: [],
    createdAt: T0,
    updatedAt: T0,
    kind: "text",
    capturedAt: "2026-10-01T11:58:00.000Z",
    mutable: true,
  });

  // Same captureId, different body: first write wins.
  const repeat = await executeNotebookEntryCreate(mem.store, {
    userId: "user-1",
    input: parseCaptureCreateInput(captureBody({ content: "Edited on retry.", kind: "link" })),
    now: () => T1,
  });
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body.entry, first.body.entry, "the stored entry is returned unchanged");
  assert.equal(mem.rows.size, 1);
  assert.equal(mem.writes, 1);

  // The extension refuses rows over 64 KiB (ExtensionOutboxWriter.swift:46-47),
  // so every text field at 64 KiB must be accepted: 64 KiB content alone, and
  // 64 KiB content + 64 KiB of the other fields together (exactly 128 KiB).
  const kib64 = "a".repeat(64 * 1024);
  assert.equal(parseCaptureCreateInput(captureBody({ content: kib64 })).content.length, 64 * 1024);
  const atLimit = parseCaptureCreateInput(
    captureBody({
      content: kib64,
      userNote: "n".repeat(32 * 1024),
      sourceTitle: "t".repeat(16 * 1024),
      sourceURL: `https://e.x/${"u".repeat(16 * 1024 - 12)}`,
    }),
  );
  assert.equal(atLimit.content.length, 64 * 1024);
  assert.equal(NOTEBOOK_CAPTURE_MAX_TEXT_BYTES, 128 * 1024);

  expectApiError(
    () => parseCaptureCreateInput(captureBody({ content: "a".repeat(128 * 1024 + 1) })),
    400,
    "capture_too_large",
  );
  // The bound is UTF-8 bytes across the text fields together, not characters.
  expectApiError(
    () =>
      parseCaptureCreateInput(
        captureBody({ content: "é".repeat(40 * 1024), userNote: "é".repeat(25 * 1024) }), // 130 KiB of UTF-8
      ),
    400,
    "capture_too_large",
  );
});

test("capture validation: UUID captureId, kind, non-empty content, ISO capturedAt, optional anchoring", () => {
  expectApiError(() => parseCaptureCreateInput(captureBody({ captureId: "not-a-uuid" })), 400, "invalid_input");
  expectApiError(() => parseCaptureCreateInput(captureBody({ captureId: undefined })), 400, "invalid_input");
  expectApiError(() => parseCaptureCreateInput(captureBody({ kind: "image" })), 400, "invalid_input");
  for (const kind of ["text", "link", "askQuery"]) {
    assert.equal(parseCaptureCreateInput(captureBody({ kind })).kind, kind);
  }
  expectApiError(() => parseCaptureCreateInput(captureBody({ content: "  " })), 400, "invalid_input");
  expectApiError(() => parseCaptureCreateInput(captureBody({ capturedAt: "yesterday" })), 400, "invalid_input");
  expectApiError(() => parseCaptureCreateInput(captureBody({ capturedAt: "2026-13-45T99:00:00Z" })), 400, "invalid_input");
  expectApiError(() => parseCaptureCreateInput(captureBody({ capturedAt: undefined })), 400, "invalid_input");
  // Swift's ISO8601DateFormatter default has no fractional seconds.
  assert.equal(
    parseCaptureCreateInput(captureBody({ capturedAt: "2026-10-01T11:58:00Z" })).capturedAt,
    "2026-10-01T11:58:00Z",
  );
  expectApiError(() => parseCaptureCreateInput(captureBody({ userNote: 5 })), 400, "invalid_input");

  const anchored = parseCaptureCreateInput(captureBody({ bookId: "atomic-habits", chapterNumber: 2 }));
  assert.equal(anchored.bookId, "atomic-habits");
  assert.equal(anchored.chapterNumber, 2);
  const unanchored = parseCaptureCreateInput(captureBody({ bookId: null, chapterNumber: null }));
  assert.equal(unanchored.bookId, null);
  assert.equal(unanchored.chapterNumber, null);
  expectApiError(() => parseCaptureCreateInput(captureBody({ chapterNumber: 2 })), 400, "invalid_input");

  const full = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem(
      "user-1",
      parseCaptureCreateInput(
        captureBody({
          kind: "link",
          bookId: "atomic-habits",
          chapterNumber: 2,
          userNote: "Read later",
          sourceTitle: "An article",
          sourceURL: "https://example.com/a",
        }),
      ),
      { entryId: CAPTURE_ID, now: T0 },
    ),
  );
  assert.equal(full.bookId, "atomic-habits");
  assert.equal(full.bookTitle, "atomic-habits");
  assert.equal(full.chapterNumber, 2);
  assert.equal(full.chapterTitle, "Chapter 2");
  assert.equal(full.kind, "link");
  assert.equal(full.userNote, "Read later");
  assert.equal(full.sourceTitle, "An article");
  assert.equal(full.sourceURL, "https://example.com/a");
});

test("idempotent create: a replay with the same Idempotency-Key returns the first outcome and never mints or stores a second row", async () => {
  const idempotencyStore = new InMemoryIdempotencyStore();
  const mem = makeEntryStore();
  let mints = 0;
  const run = () =>
    runNotebookEntryCreate({
      idempotencyStore,
      entryStore: mem.store,
      accountId: "user-1",
      key: "8a0c2f7e-5d1b-4b6e-9f3a-7c2d1e0b9a86",
      input: parseNoteCreateInput(noteBody()),
      mintId: () => {
        mints += 1;
        return mints === 1 ? UUID_A : UUID_B;
      },
      now: () => T0,
    });

  const first = await run();
  const second = await run();
  assert.equal(first.kind, "applied");
  assert.equal(second.kind, "replayed");
  assert.equal(mints, 1, "uuid minting happens inside execute, so a replay never mints");
  assert.equal(mem.rows.size, 1);
  assert.equal(second.status, 201);
  assert.deepEqual(second.body, first.body);
});

// ── Update parser ─────────────────────────────────────────────────────────────

test("note update requires at least one of content|tags|snippet|anchor|color and validates each like create", () => {
  expectApiError(() => parseNoteUpdateInput({}), 400, "invalid_input");
  expectApiError(() => parseNoteUpdateInput({ id: `note:${UUID_A}`, bookId: "x" }), 400, "invalid_input");
  assert.deepEqual(parseNoteUpdateInput({ content: "New text." }), { content: "New text." });
  assert.deepEqual(parseNoteUpdateInput({ tags: [] }), { tags: [] });
  assert.deepEqual(parseNoteUpdateInput({ tags: [" x ", "x"] }), { tags: ["x"] });
  assert.equal(parseNoteUpdateInput({ snippet: "s".repeat(700) }).snippet!.length, 500);
  assert.equal(parseNoteUpdateInput({ color: "green" }).color, "green");
  assert.deepEqual(parseNoteUpdateInput({ anchor: { ...ANCHOR } }).anchor, ANCHOR);
  expectApiError(() => parseNoteUpdateInput({ content: "" }), 400, "invalid_input");
  expectApiError(() => parseNoteUpdateInput({ content: "x".repeat(20001) }), 400, "invalid_input");
  expectApiError(() => parseNoteUpdateInput({ anchor: { ...ANCHOR, endChar: 1 } }), 400, "invalid_anchor");
  expectApiError(() => parseNoteUpdateInput({ color: "black" }), 400, "invalid_input");
});

test("applyNoteUpdate keeps identity and createdAt, applies the patch, and always moves updatedAt later", () => {
  const item = buildNotebookEntryItem("user-1", parseNoteCreateInput(noteBody()), { entryId: UUID_A, now: T0 });
  const updated = applyNoteUpdate(item, { content: "Make the cue obvious and easy.", tags: [] }, T1);
  assert.equal(updated.entryId, UUID_A);
  assert.equal(updated.createdAt, T0);
  assert.equal(updated.updatedAt, T1);
  assert.equal(updated.content, "Make the cue obvious and easy.");
  assert.deepEqual(updated.tags, []);
  assert.equal(updated.snippet, item.snippet);

  // A clock that has not advanced (or went backwards) still yields a later updatedAt.
  const sameInstant = applyNoteUpdate(item, { color: "green" }, T0);
  assert.ok(
    Date.parse(sameInstant.updatedAt) > Date.parse(item.updatedAt),
    `updatedAt must move later when the clock has not advanced (got ${sameInstant.updatedAt})`,
  );
  const backwards = applyNoteUpdate(item, { color: "green" }, "2026-09-01T00:00:00.000Z");
  assert.ok(
    Date.parse(backwards.updatedAt) > Date.parse(item.updatedAt),
    `updatedAt must move later when the clock went backwards (got ${backwards.updatedAt})`,
  );
  assert.equal(item.updatedAt, T0, "the input item is not mutated");
});

// ── Entry-id classifier ───────────────────────────────────────────────────────

test("classifyNotebookEntryId: <type>:<uuid> is first-class; derived and commitment ids are read-only; bare or highlight: ids are highlights", () => {
  assert.deepEqual(classifyNotebookEntryId(`note:${UUID_A}`), { kind: "first_class", entryType: "note", entryId: UUID_A });
  assert.deepEqual(classifyNotebookEntryId(`bookmark:${UUID_A}`), {
    kind: "first_class",
    entryType: "bookmark",
    entryId: UUID_A,
  });
  assert.deepEqual(classifyNotebookEntryId(`capture:${CAPTURE_ID}`), {
    kind: "first_class",
    entryType: "capture",
    entryId: CAPTURE_ID,
  });

  assert.deepEqual(classifyNotebookEntryId("note:atomic-habits:3"), { kind: "derived", entryType: "note" });
  assert.deepEqual(classifyNotebookEntryId("bookmark:atomic-habits:3:0"), { kind: "derived", entryType: "bookmark" });
  assert.deepEqual(classifyNotebookEntryId("commitment:c-1"), { kind: "derived", entryType: "commitment" });
  assert.deepEqual(classifyNotebookEntryId(`commitment:${UUID_A}`), { kind: "derived", entryType: "commitment" });

  assert.deepEqual(classifyNotebookEntryId(UUID_A), { kind: "highlight", highlightId: UUID_A });
  assert.deepEqual(classifyNotebookEntryId(`highlight:${UUID_A}`), { kind: "highlight", highlightId: UUID_A });
  assert.deepEqual(classifyNotebookEntryId("hl-1"), { kind: "highlight", highlightId: "hl-1" });

  for (const bad of [
    "",
    "note:",
    "note:not-a-uuid",
    `note:${UUID_A}:extra`,
    "bookmark:atomic-habits:3",
    "capture:not-a-uuid",
    "highlight:",
    "highlight:a:b",
    "commitment:",
    `reflection:${UUID_A}`,
    `unknown:${UUID_A}`,
  ]) {
    assert.deepEqual(classifyNotebookEntryId(bad), { kind: "invalid" }, `expected invalid for ${JSON.stringify(bad)}`);
  }
});

// ── E (core half). mutable flag on every projection ──────────────────────────

test("mutable: true on first-class entries and highlights, false on derived chapter-state entries", () => {
  const note = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem("user-1", parseNoteCreateInput(noteBody()), { entryId: UUID_A, now: T0 }),
  );
  assert.equal(note.mutable, true);

  const highlight = highlightItemToNotebookEntry({
    userId: "user-1",
    highlightId: UUID_B,
    bookId: "atomic-habits",
    bookTitle: "Atomic Habits",
    chapterNumber: 3,
    chapterTitle: "Chapter 3",
    color: "yellow",
    snippet: "A span.",
    anchor: ANCHOR,
    createdAt: T0,
    updatedAt: T0,
  });
  assert.equal(highlight.mutable, true);

  const derived = buildChapterStateNotebookEntries(
    { notes: "A plain note.", bookmarkedTakeawayTexts: { "0": "A bookmarked line." } },
    { bookId: "atomic-habits", bookTitle: "Atomic Habits", chapterNumber: 3, chapterTitle: "Chapter 3", createdAt: T0 },
  );
  assert.equal(derived.length, 2);
  for (const e of derived) assert.equal(e.mutable, false, `${e.id} is derived and read-only`);
});

// ── G (core half). include=captures gate ─────────────────────────────────────

test("buildFirstClassNotebookEntries omits captures unless include=captures; parseNotebookIncludes ignores unknown tokens", () => {
  const items = [
    buildNotebookEntryItem("user-1", parseNoteCreateInput(noteBody()), { entryId: UUID_A, now: T0 }),
    buildNotebookEntryItem(
      "user-1",
      parseBookmarkCreateInput({ type: "bookmark", bookId: "atomic-habits", chapterNumber: 3 }),
      { entryId: UUID_B, now: T0 },
    ),
    buildNotebookEntryItem("user-1", parseCaptureCreateInput(captureBody()), { entryId: CAPTURE_ID, now: T0 }),
  ];
  const defaults = buildFirstClassNotebookEntries(items, { includeCaptures: false });
  assert.deepEqual(
    defaults.map((e) => e.type).sort(),
    ["bookmark", "note"],
  );
  const withCaptures = buildFirstClassNotebookEntries(items, { includeCaptures: true });
  assert.deepEqual(withCaptures.map((e) => e.type).sort(), ["bookmark", "capture", "note"]);
  assert.ok(withCaptures.every((e) => e.mutable === true), "every first-class entry is mutable");

  assert.deepEqual(parseNotebookIncludes([]), { captures: false });
  assert.deepEqual(parseNotebookIncludes(["captures"]), { captures: true });
  assert.deepEqual(parseNotebookIncludes(["foo,captures"]), { captures: true });
  assert.deepEqual(parseNotebookIncludes(["foo", " captures "]), { captures: true });
  assert.deepEqual(parseNotebookIncludes(["foo", "bar"]), { captures: false });
  assert.deepEqual(parseNotebookIncludes(["Captures"]), { captures: false });
});

// ── I. Null-safe filters ──────────────────────────────────────────────────────

test("search= over entries with null bookTitle/chapterTitle does not throw; chapter= never matches chapterNumber null", () => {
  const capture = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem("user-1", parseCaptureCreateInput(captureBody()), { entryId: CAPTURE_ID, now: T0 }),
  );
  const bookNote = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem(
      "user-1",
      parseNoteCreateInput({ type: "note", bookId: "atomic-habits", content: "Book-level idea" }),
      { entryId: UUID_A, now: T0 },
    ),
  );
  const chapterNote = notebookEntryItemToNotebookEntry(
    buildNotebookEntryItem(
      "user-1",
      parseNoteCreateInput(noteBody({ chapterNumber: 0, content: "Chapter zero idea" })),
      { entryId: UUID_B, now: T0 },
    ),
  );
  const all: NotebookEntry[] = [capture, bookNote, chapterNote];
  assert.equal(capture.bookTitle, null);
  assert.equal(capture.chapterTitle, null);

  // search never throws on null titles and still matches content / titles.
  assert.doesNotThrow(() => filterNotebookEntries(all, { search: "anything" }));
  assert.deepEqual(filterNotebookEntries(all, { search: "SAFARI" }).map((e) => e.id), [capture.id]);
  assert.deepEqual(filterNotebookEntries(all, { search: "habit loop" }).map((e) => e.id), [chapterNote.id]);
  assert.deepEqual(
    filterNotebookEntries(all, { search: "Atomic Habits" }).map((e) => e.id),
    [chapterNote.id],
    "bookTitle 'Atomic Habits' matches; the book-level note's bookTitle defaults to the 'atomic-habits' slug",
  );

  // chapter= never matches a null chapterNumber (0 is a real chapter).
  assert.deepEqual(filterNotebookEntries(all, { chapter: 0 }).map((e) => e.id), [chapterNote.id]);
  for (const e of filterNotebookEntries(all, { chapter: 0 })) assert.notEqual(e.chapterNumber, null);

  // bookId= never matches an unanchored (null bookId) capture.
  assert.deepEqual(
    filterNotebookEntries(all, { bookId: "atomic-habits" }).map((e) => e.id).sort(),
    [bookNote.id, chapterNote.id].sort(),
  );
  // Absent filters match everything.
  assert.equal(filterNotebookEntries(all, {}).length, 3);
  assert.equal(filterNotebookEntries(all, { bookId: null, chapter: null, search: "" }).length, 3);
});

// ── Stored-row normaliser ─────────────────────────────────────────────────────

test("rowToNotebookEntryItem strips DynamoDB keys and round-trips a stored item", () => {
  const item = buildNotebookEntryItem("user-1", parseNoteCreateInput(noteBody()), { entryId: UUID_A, now: T0 });
  const row = {
    PK: "BOOKUSER#user-1",
    SK: notebookEntrySk("note", UUID_A),
    entity: "BOOK_USER_NOTEBOOK_ENTRY",
    ...item,
  };
  assert.deepEqual(rowToNotebookEntryItem(row), item);
  assert.equal(rowToNotebookEntryItem({ PK: "x", SK: "y" }), null);
  assert.equal(rowToNotebookEntryItem({ ...row, entryType: "highlight" }), null);
});
