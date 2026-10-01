/**
 * `/book/me/notebook` route seams (W1-BE-NOTEBOOK; CL-047, CL-100).
 *
 * Red-team targets:
 *  B  POST dispatches on `type` (note/bookmark/capture → the first-class create
 *     seam; absent/"highlight" → the unchanged highlight seam; anything else →
 *     400 unsupported_type, nothing written), inside `runIdempotent`
 *     (`notebook.post`).
 *  C  PATCH addresses first-class notes by `id` / legacy `highlightId`.
 *  D  DELETE addresses namespaced ids; derived ids are read-only.
 *  E  GET carries the fourth (first-class) source with `mutable` on every entry,
 *     and a failing read fails the request (unknown is not empty).
 *  G  captures are created and listed only with `include=captures`.
 *
 * The pure core (`notebook-entries-core.ts`) and `runIdempotent` run for real;
 * only the DynamoDB repos, the account guard and env are stubbed. The entry-repo
 * stub keeps the repo's documented semantics (bookmark uniqueness per
 * (bookId, chapterNumber), capture first-write-wins, 404 on a missing row) so
 * the route's status mapping is exercised end to end.
 *
 * Every Idempotency-Key is a UUID (a plausible iOS mutation id), so the format
 * check W1-BE-INFRA-IAP adds to idempotency-core keeps these tests green.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { InMemoryIdempotencyStore } from "@/app/app/api/book/_lib/idempotency-core";
import {
  applyNoteUpdate,
  type ParsedNoteUpdate,
} from "@/app/app/api/book/_lib/notebook-entries-core";
import type {
  BookUserHighlightItem,
  BookUserNotebookEntryItem,
  NotebookEntry,
  NotebookFirstClassEntryType,
} from "@/app/app/api/book/_lib/types";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "user-1";
const TABLE = "book-table-test";
const guards = guardStub({ sub: USER, email: "user@test" });

const NOTE_ID = "6f1c2a4e-2b1d-4c0e-9d7a-1f2e3d4c5b6a";
const BOOK_LEVEL_NOTE_ID = "0b6c1f0e-5d4a-4c3b-8a29-7e6f5d4c3b2a";
const BOOKMARK_ID = "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d";
const CAPTURE_ID = "3c2b1a09-8f7e-4d6c-8b5a-493827161504";
const MISSING_ID = "11111111-2222-4333-8444-555555555555";
const HIGHLIGHT_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

const ANCHOR = {
  variant: "standard",
  tone: "direct",
  blockType: "paragraph",
  blockIndex: 2,
  startChar: 10,
  endChar: 42,
} as const;

const T0 = "2026-01-01T00:00:00.000Z";

// ── In-memory stand-ins for the DynamoDB partition ────────────────────────────

let entryRows = new Map<string, BookUserNotebookEntryItem>();
let bookmarkMarkers = new Map<string, string>();
let highlightRows = new Map<string, BookUserHighlightItem>();
let listEntriesError: Error | null = null;
let listHighlightsError: Error | null = null;

const rowKey = (type: NotebookFirstClassEntryType, id: string) => `${type}:${id}`;

const insertNote = makeSpy(async (item: BookUserNotebookEntryItem) => {
  entryRows.set(rowKey("note", item.entryId), item);
  return item;
});
const insertBookmark = makeSpy(async (item: BookUserNotebookEntryItem) => {
  const marker = `${item.userId}#${item.bookId}#${item.chapterNumber}`;
  const existingId = bookmarkMarkers.get(marker);
  if (existingId) {
    const existing = entryRows.get(rowKey("bookmark", existingId));
    assert.ok(existing, "bookmark marker must point at a stored row");
    return { created: false, item: existing };
  }
  bookmarkMarkers.set(marker, item.entryId);
  entryRows.set(rowKey("bookmark", item.entryId), item);
  return { created: true, item };
});
const insertCapture = makeSpy(async (item: BookUserNotebookEntryItem) => {
  const existing = entryRows.get(rowKey("capture", item.entryId));
  if (existing) return { created: false, item: existing };
  entryRows.set(rowKey("capture", item.entryId), item);
  return { created: true, item };
});
const createNotebookEntryStore = makeSpy((_table: string) => ({
  insertNote,
  insertBookmark,
  insertCapture,
}));
const listNotebookEntryItems = makeSpy(async (_table: string, userId: string) => {
  if (listEntriesError) throw listEntriesError;
  return [...entryRows.values()].filter((row) => row.userId === userId);
});
const updateNotebookNote = makeSpy(
  async (_table: string, userId: string, entryId: string, patch: ParsedNoteUpdate) => {
    const current = entryRows.get(rowKey("note", entryId));
    if (!current || current.userId !== userId) {
      throw new BookApiError(404, "not_found", "Notebook entry not found.");
    }
    const next = applyNoteUpdate(current, patch, new Date().toISOString());
    entryRows.set(rowKey("note", entryId), next);
    return next;
  },
);
const deleteNotebookEntry = makeSpy(
  async (_table: string, userId: string, entryType: NotebookFirstClassEntryType, entryId: string) => {
    const current = entryRows.get(rowKey(entryType, entryId));
    if (!current || current.userId !== userId) {
      throw new BookApiError(404, "not_found", "Notebook entry not found.");
    }
    entryRows.delete(rowKey(entryType, entryId));
  },
);
const getNotebookEntryItem = makeSpy(async () => {
  throw new Error("the route must not read single entries directly");
});

const createHighlight = makeSpy(async (_table: string, item: BookUserHighlightItem) => {
  const stored = { ...item, createdAt: T0, updatedAt: T0 };
  highlightRows.set(item.highlightId, stored);
  return stored;
});
const listHighlights = makeSpy(async (_table: string, userId: string) => {
  if (listHighlightsError) throw listHighlightsError;
  return [...highlightRows.values()].filter((row) => row.userId === userId);
});
const updateHighlight = makeSpy(
  async (_table: string, userId: string, highlightId: string, patch: Record<string, unknown>) => {
    const current = highlightRows.get(highlightId);
    if (!current || current.userId !== userId) {
      throw new BookApiError(404, "not_found", "Highlight not found.");
    }
    const next = { ...current, ...patch, updatedAt: "2026-01-02T00:00:00.000Z" };
    highlightRows.set(highlightId, next);
    return next;
  },
);
const deleteHighlight = makeSpy(async (_table: string, userId: string, highlightId: string) => {
  const current = highlightRows.get(highlightId);
  if (!current || current.userId !== userId) {
    throw new BookApiError(404, "not_found", "Highlight not found.");
  }
  highlightRows.delete(highlightId);
});
const getHighlight = makeSpy(async () => null);

const queryChapterStatesForNotebook = makeSpy(async () => [
  {
    SK: "BOOKSTATE#atomic-habits#3",
    bookId: "atomic-habits",
    chapterNumber: 3,
    bookTitle: "Atomic Habits",
    chapterTitle: "The Habit Loop",
    updatedAt: "2026-01-03T00:00:00.000Z",
    state: {
      notes: "derived chapter note",
      bookmarkedTakeawayTexts: { "0": "derived takeaway" },
    },
  },
]);
const queryCommitmentItemsForNotebook = makeSpy(async () => [
  {
    commitmentId: "c1",
    bookId: "atomic-habits",
    chapterNumber: 2,
    ifThenPlan: "If I brush my teeth, then I floss.",
    followThroughReflection: "Did it daily.",
    followThroughSubmittedAt: "2026-01-04T00:00:00.000Z",
  },
]);

/** A REAL runIdempotent decision over an in-memory store (store name recorded). */
let idempotencyStore = new InMemoryIdempotencyStore();
const createDynamoIdempotencyStore = makeSpy((_table: string, _name: string) => idempotencyStore);

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => TABLE },
  "./env": { getBookTableName: async () => TABLE },
  "@/app/app/api/book/_lib/book-state-repo": { queryChapterStatesForNotebook },
  "@/app/app/api/book/_lib/commitment-repo": { queryCommitmentItemsForNotebook },
  "@/app/app/api/book/_lib/notebook-highlight-repo": {
    createHighlight,
    getHighlight,
    listHighlights,
    updateHighlight,
    deleteHighlight,
  },
  "@/app/app/api/book/_lib/notebook-entry-repo": {
    createNotebookEntryStore,
    getNotebookEntryItem,
    listNotebookEntryItems,
    updateNotebookNote,
    deleteNotebookEntry,
  },
  "@/app/app/api/book/_lib/idempotency-repo": { createDynamoIdempotencyStore },
});

let GET: typeof import("./route").GET;
let POST: typeof import("./route").POST;
let PATCH: typeof import("./route").PATCH;
let DELETE: typeof import("./route").DELETE;

before(async () => {
  ({ GET, POST, PATCH, DELETE } = await import("./route"));
});

after(() => harness.restore());

const ALL_SPIES = [
  insertNote,
  insertBookmark,
  insertCapture,
  createNotebookEntryStore,
  listNotebookEntryItems,
  updateNotebookNote,
  deleteNotebookEntry,
  getNotebookEntryItem,
  createHighlight,
  listHighlights,
  updateHighlight,
  deleteHighlight,
  getHighlight,
  queryChapterStatesForNotebook,
  queryCommitmentItemsForNotebook,
  createDynamoIdempotencyStore,
];

beforeEach(() => {
  guards.reset();
  entryRows = new Map();
  bookmarkMarkers = new Map();
  highlightRows = new Map();
  listEntriesError = null;
  listHighlightsError = null;
  idempotencyStore = new InMemoryIdempotencyStore();
  for (const spy of ALL_SPIES) spy.calls.length = 0;
});

// ── Request helpers ───────────────────────────────────────────────────────────

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";
const BASE_URL = "https://app.chapterflow.ca/app/api/book/me/notebook";

function jsonRequest(method: "POST" | "PATCH", body: unknown, idempotencyKey?: string): Request {
  return new Request(BASE_URL, {
    method,
    headers: {
      authorization: `Bearer ${FAKE_JWT}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
}

function getRequest(query = ""): Request {
  return new Request(`${BASE_URL}${query}`, {
    method: "GET",
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

function deleteRequest(query: string): Request {
  return new Request(`${BASE_URL}${query}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

type ErrorBody = { error?: { code?: string; message?: string; requestId?: string } };

async function expectError(response: Response, status: number, code: string): Promise<void> {
  const body = (await response.json()) as ErrorBody;
  assert.equal(response.status, status, `expected ${status} ${code}, got ${response.status} ${JSON.stringify(body)}`);
  assert.equal(body.error?.code, code, `expected error code ${code}`);
  assert.equal(typeof body.error?.requestId, "string", "error envelope carries a requestId");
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
    anchor: ANCHOR,
    bookTitle: "Atomic Habits",
    chapterTitle: "The Habit Loop",
    ...overrides,
  };
}

function captureBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "capture",
    captureId: CAPTURE_ID,
    kind: "link",
    content: "Shared paragraph about habit stacking.",
    sourceTitle: "A blog",
    sourceURL: "https://example.com/post",
    capturedAt: "2026-10-01T11:58:00.000Z",
    ...overrides,
  };
}

function highlightBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bookId: "atomic-habits",
    chapterNumber: 3,
    color: "yellow",
    snippet: "The cue triggers the brain",
    anchor: ANCHOR,
    ...overrides,
  };
}

function seedEntry(item: Partial<BookUserNotebookEntryItem> & {
  entryType: NotebookFirstClassEntryType;
  entryId: string;
}): BookUserNotebookEntryItem {
  const row: BookUserNotebookEntryItem = {
    userId: USER,
    bookId: "atomic-habits",
    bookTitle: "Atomic Habits",
    chapterNumber: 3,
    chapterTitle: "The Habit Loop",
    content: "stored",
    tags: [],
    createdAt: T0,
    updatedAt: T0,
    ...item,
  };
  entryRows.set(rowKey(row.entryType, row.entryId), row);
  if (row.entryType === "bookmark") {
    bookmarkMarkers.set(`${row.userId}#${row.bookId}#${row.chapterNumber}`, row.entryId);
  }
  return row;
}

function seedHighlight(): BookUserHighlightItem {
  const row: BookUserHighlightItem = {
    userId: USER,
    highlightId: HIGHLIGHT_ID,
    bookId: "atomic-habits",
    bookTitle: "Atomic Habits",
    chapterNumber: 3,
    chapterTitle: "The Habit Loop",
    color: "yellow",
    snippet: "highlighted words",
    anchor: { ...ANCHOR },
    createdAt: T0,
    updatedAt: T0,
  };
  highlightRows.set(row.highlightId, row);
  return row;
}

function seedFullNotebook(): void {
  seedEntry({ entryType: "note", entryId: NOTE_ID, content: "first-class chapter note" });
  seedEntry({
    entryType: "note",
    entryId: BOOK_LEVEL_NOTE_ID,
    chapterNumber: null,
    chapterTitle: null,
    content: "book-level ask answer",
  });
  seedEntry({ entryType: "bookmark", entryId: BOOKMARK_ID, snippet: "bookmarked words" });
  seedEntry({
    entryType: "capture",
    entryId: CAPTURE_ID,
    bookId: null,
    bookTitle: null,
    chapterNumber: null,
    chapterTitle: null,
    content: "unanchored shared text",
    kind: "text",
    capturedAt: "2026-10-01T11:58:00.000Z",
  });
  seedHighlight();
}

type ListBody = {
  entries: NotebookEntry[];
  items: NotebookEntry[];
  totalCount: number;
  nextCursor: string | null;
  hasMore: boolean;
};

async function listIds(query = ""): Promise<{ body: ListBody; ids: string[] }> {
  const response = await GET(getRequest(query));
  const body = (await response.json()) as ListBody;
  assert.equal(response.status, 200, `GET ${query} must be 200, got ${JSON.stringify(body)}`);
  return { body, ids: body.entries.map((e) => e.id).sort() };
}

function firstClassWrites(): number {
  return insertNote.calls.length + insertBookmark.calls.length + insertCapture.calls.length;
}

// ── B: POST type dispatch ─────────────────────────────────────────────────────

test("B: POST type note reaches the note create seam and returns 201 { entry } with note:<uuid>, mutable true", async () => {
  const key = "5d2f8a3c-1b4e-4c6d-9e8f-0a1b2c3d4e5f";
  const response = await POST(jsonRequest("POST", noteBody(), key));
  const body = (await response.json()) as { entry: NotebookEntry };

  assert.equal(response.status, 201, `note create must be 201, got ${JSON.stringify(body)}`);
  assert.match(body.entry.id, /^note:[0-9a-f-]{36}$/, "entry id is note:<uuid>");
  assert.equal(body.entry.type, "note");
  assert.equal(body.entry.bookId, "atomic-habits");
  assert.equal(body.entry.chapterNumber, 3);
  assert.equal(body.entry.chapterTitle, "The Habit Loop");
  assert.equal(body.entry.content, "Make the cue obvious.");
  assert.deepEqual(body.entry.tags, ["ai-answer"]);
  assert.equal(body.entry.snippet, "The cue triggers the brain");
  assert.equal(body.entry.color, "yellow");
  assert.deepEqual(body.entry.anchor, ANCHOR);
  assert.equal(body.entry.mutable, true);
  assert.equal(typeof body.entry.updatedAt, "string", "a first-class entry carries updatedAt");
  assert.equal(Object.keys(body.entry).at(-1), "mutable", "mutable is the last key");

  assert.equal(insertNote.calls.length, 1, "exactly one note stored");
  assert.equal(createHighlight.calls.length, 0, "a note never reaches the highlight seam");
  assert.deepEqual(createNotebookEntryStore.calls, [[TABLE]]);
  assert.deepEqual(
    createDynamoIdempotencyStore.calls,
    [[TABLE, "notebook.post"]],
    "every create runs in the notebook.post idempotency store",
  );
  const stored = insertNote.calls[0]?.[0];
  assert.ok(stored, "the stored row is recorded");
  assert.equal(stored.userId, USER, "the row is owned by the authenticated account");
  assert.equal(`note:${stored.entryId}`, body.entry.id, "the response projects the stored row");
});

test("B: a book-level note (chapterNumber null or absent) is 201 with chapterNumber and chapterTitle null", async () => {
  for (const chapter of [null, undefined]) {
    const response = await POST(
      jsonRequest("POST", noteBody({ chapterNumber: chapter, chapterTitle: undefined, anchor: undefined })),
    );
    const body = (await response.json()) as { entry: NotebookEntry };
    assert.equal(response.status, 201, `book-level note must be 201, got ${JSON.stringify(body)}`);
    assert.equal(body.entry.chapterNumber, null, "chapterNumber is null for a book-level note");
    assert.equal(body.entry.chapterTitle, null, "chapterTitle is null, never 'Chapter null'");
  }
  assert.equal(insertNote.calls.length, 2, "both book-level notes stored");
});

test("B: POST with no type, or type highlight, keeps the highlight seam and its 201 projection", async () => {
  for (const body of [highlightBody(), highlightBody({ type: "highlight" })]) {
    const response = await POST(jsonRequest("POST", body));
    const payload = (await response.json()) as { entry: NotebookEntry };
    assert.equal(response.status, 201, `highlight create must be 201, got ${JSON.stringify(payload)}`);
    assert.match(payload.entry.id, /^highlight:/, "entry id is highlight:<id>");
    assert.equal(payload.entry.type, "highlight");
    assert.equal(payload.entry.content, "The cue triggers the brain");
    assert.equal(payload.entry.bookTitle, "atomic-habits", "bookTitle defaults to bookId");
    assert.equal(payload.entry.chapterTitle, "Chapter 3", "chapterTitle defaults to Chapter <n>");
    assert.equal(payload.entry.mutable, true);
  }
  assert.equal(createHighlight.calls.length, 2, "both highlight creates reach createHighlight");
  assert.equal(firstClassWrites(), 0, "a highlight never reaches the first-class store");
});

test("B: any other type is 400 unsupported_type and writes nothing (not even an idempotency record)", async () => {
  const key = "7e6d5c4b-3a29-4817-8f6e-5d4c3b2a1908";
  for (const type of ["commitment", "reflection", "Note", "", 7, null, { note: true }]) {
    const response = await POST(jsonRequest("POST", noteBody({ type }), key));
    await expectError(response, 400, "unsupported_type");
  }
  assert.equal(firstClassWrites(), 0, "no first-class row written");
  assert.equal(createHighlight.calls.length, 0, "no highlight written");

  // The refused requests reserved nothing: the same key now executes a real create.
  const response = await POST(jsonRequest("POST", noteBody(), key));
  assert.equal(response.status, 201, "the key was never reserved by the refused requests");
  assert.equal(insertNote.calls.length, 1, "the valid create executed");
});

test("B: invalid note input is 400 invalid_input and writes nothing", async () => {
  for (const body of [
    noteBody({ content: "   " }),
    noteBody({ content: "x".repeat(20001) }),
    noteBody({ bookId: undefined }),
    noteBody({ chapterNumber: -1 }),
    noteBody({ chapterNumber: 2.5 }),
  ]) {
    const response = await POST(jsonRequest("POST", body));
    await expectError(response, 400, "invalid_input");
  }
  assert.equal(firstClassWrites(), 0, "no row written for invalid input");
});

test("B: an Idempotency-Key replay returns the first outcome and never mints a second row", async () => {
  const key = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const first = await POST(jsonRequest("POST", noteBody(), key));
  const firstBody = (await first.json()) as { entry: NotebookEntry };
  const second = await POST(jsonRequest("POST", noteBody({ content: "different text" }), key));
  const secondBody = (await second.json()) as { entry: NotebookEntry };

  assert.equal(first.status, 201, "first create is 201");
  assert.equal(second.status, 201, "the replay returns the first status");
  assert.deepEqual(secondBody, firstBody, "the replay returns the first body");
  assert.equal(insertNote.calls.length, 1, "exactly one row minted");
});

test("B: a concurrent duplicate (key still in progress) is 409 idempotency_in_progress and writes nothing", async () => {
  const key = "2a3b4c5d-6e7f-4809-9a1b-2c3d4e5f6071";
  const reserved = await idempotencyStore.reserve(USER, key);
  assert.equal(reserved.kind, "reserved", "the first request holds the key");

  for (const body of [noteBody(), captureBody(), highlightBody()]) {
    const response = await POST(jsonRequest("POST", body, key));
    await expectError(response, 409, "idempotency_in_progress");
  }
  assert.equal(firstClassWrites(), 0, "no first-class row written while in progress");
  assert.equal(createHighlight.calls.length, 0, "no highlight written while in progress");
});

test("B: bookmark create is 201, and a second create on the same chapter is 200 with the same entry", async () => {
  const body = { type: "bookmark", bookId: "atomic-habits", chapterNumber: 4, snippet: "a line" };
  const first = await POST(jsonRequest("POST", body, "8b7a6958-4736-4251-9e0d-fcba98765432"));
  const firstBody = (await first.json()) as { entry: NotebookEntry };
  const second = await POST(jsonRequest("POST", body, "c4d5e6f7-0819-4a2b-8c3d-4e5f60718293"));
  const secondBody = (await second.json()) as { entry: NotebookEntry };

  assert.equal(first.status, 201, `first bookmark is 201, got ${JSON.stringify(firstBody)}`);
  assert.match(firstBody.entry.id, /^bookmark:[0-9a-f-]{36}$/, "bookmark id is bookmark:<uuid>");
  assert.equal(firstBody.entry.content, "a line", "a bookmark's content is its snippet");
  assert.equal(second.status, 200, "an existing bookmark answers 200");
  assert.equal(secondBody.entry.id, firstBody.entry.id, "the existing entry is returned");
  const stored = [...entryRows.values()].filter((row) => row.entryType === "bookmark");
  assert.equal(stored.length, 1, "exactly one bookmark row stored");
});

test("B: bookmark without an integer chapterNumber is 400 invalid_input", async () => {
  const response = await POST(
    jsonRequest("POST", { type: "bookmark", bookId: "atomic-habits", chapterNumber: null }),
  );
  await expectError(response, 400, "invalid_input");
  assert.equal(firstClassWrites(), 0, "nothing stored");
});

// ── G: capture create and the include=captures gate ───────────────────────────

test("G: POST type capture is 201 capture:<captureId>; a repeat is 200 with the first write unchanged", async () => {
  const first = await POST(jsonRequest("POST", captureBody(), "d0e1f2a3-b4c5-4d6e-8f70-8192a3b4c5d6"));
  const firstBody = (await first.json()) as { entry: NotebookEntry };
  assert.equal(first.status, 201, `capture create is 201, got ${JSON.stringify(firstBody)}`);
  assert.equal(firstBody.entry.id, `capture:${CAPTURE_ID}`, "capture id is capture:<captureId>");
  assert.equal(firstBody.entry.type, "capture");
  assert.equal(firstBody.entry.bookId, null, "an unanchored capture has a null bookId");
  assert.equal(firstBody.entry.bookTitle, null, "and a null bookTitle");
  assert.equal(firstBody.entry.chapterNumber, null);
  assert.equal(firstBody.entry.chapterTitle, null);
  assert.equal(firstBody.entry.kind, "link");
  assert.equal(firstBody.entry.sourceURL, "https://example.com/post");
  assert.equal(firstBody.entry.capturedAt, "2026-10-01T11:58:00.000Z");
  assert.equal(firstBody.entry.mutable, true);

  const repeat = await POST(
    jsonRequest("POST", captureBody({ content: "edited later" }), "e1f2a3b4-c5d6-4e7f-9081-92a3b4c5d6e7"),
  );
  const repeatBody = (await repeat.json()) as { entry: NotebookEntry };
  assert.equal(repeat.status, 200, "a repeat capture answers 200");
  assert.deepEqual(repeatBody.entry, firstBody.entry, "the first write wins");
  assert.equal(
    entryRows.get(rowKey("capture", CAPTURE_ID))?.content,
    "Shared paragraph about habit stacking.",
    "the stored capture is unchanged",
  );
});

test("G: a capture over 128 KiB of text is 400 capture_too_large; a 64 KiB one is accepted", async () => {
  const tooLarge = await POST(
    jsonRequest("POST", captureBody({ content: "x".repeat(128 * 1024 + 1), sourceURL: undefined, sourceTitle: undefined })),
  );
  await expectError(tooLarge, 400, "capture_too_large");
  assert.equal(firstClassWrites(), 0, "nothing stored for an oversized capture");

  const extensionSized = await POST(jsonRequest("POST", captureBody({ content: "y".repeat(64 * 1024) })));
  assert.equal(extensionSized.status, 201, "an extension-sized capture is accepted");
});

test("G: GET omits captures by default and returns them only with include=captures", async () => {
  const created = await POST(jsonRequest("POST", captureBody()));
  assert.equal(created.status, 201, "capture stored");
  const captureEntryId = `capture:${CAPTURE_ID}`;

  const plain = await listIds();
  assert.ok(!plain.ids.includes(captureEntryId), "default GET must not list captures");

  const unknownOnly = await listIds("?include=everything");
  assert.ok(!unknownOnly.ids.includes(captureEntryId), "an unknown include token is ignored");

  for (const query of ["?include=captures", "?include=bogus,captures", "?include=bogus&include=captures"]) {
    const { ids, body } = await listIds(query);
    assert.ok(ids.includes(captureEntryId), `GET ${query} lists the capture`);
    const capture = body.entries.find((e) => e.id === captureEntryId);
    assert.equal(capture?.mutable, true, "a capture is mutable");
  }
});

// ── E: GET fourth source, mutable flag, fail-together ─────────────────────────

test("E: GET returns first-class notes and bookmarks mutable true, derived entries mutable false", async () => {
  seedFullNotebook();
  const { body, ids } = await listIds();

  assert.deepEqual(
    ids,
    [
      `bookmark:${BOOKMARK_ID}`,
      "bookmark:atomic-habits:3:0",
      "commitment:c1",
      `highlight:${HIGHLIGHT_ID}`,
      `note:${BOOK_LEVEL_NOTE_ID}`,
      `note:${NOTE_ID}`,
      "note:atomic-habits:3",
    ].sort(),
    "every source is listed, captures excluded by default",
  );
  const mutability = Object.fromEntries(body.entries.map((e) => [e.id, e.mutable]));
  assert.deepEqual(mutability, {
    [`bookmark:${BOOKMARK_ID}`]: true,
    [`note:${NOTE_ID}`]: true,
    [`note:${BOOK_LEVEL_NOTE_ID}`]: true,
    [`highlight:${HIGHLIGHT_ID}`]: true,
    "note:atomic-habits:3": false,
    "bookmark:atomic-habits:3:0": false,
    "commitment:c1": false,
  });
  for (const entry of body.entries) {
    assert.equal(typeof entry.mutable, "boolean", `${entry.id} carries a boolean mutable`);
  }
  assert.equal(body.totalCount, 7, "totalCount counts every listed entry");
  assert.deepEqual(body.items, body.entries, "items mirrors entries");
  const bookLevel = body.entries.find((e) => e.id === `note:${BOOK_LEVEL_NOTE_ID}`);
  assert.equal(bookLevel?.chapterNumber, null, "a book-level note lists with chapterNumber null");
  assert.equal(bookLevel?.chapterTitle, null, "and chapterTitle null");
  assert.deepEqual(listNotebookEntryItems.calls, [[TABLE, USER]], "the fourth source is read for the caller");
});

test("E: a failing first-class entry read fails the request with a 5xx, never a partial list", async () => {
  seedFullNotebook();
  listEntriesError = new Error("DynamoDB throttled the notebook entry query");
  const response = await GET(getRequest());
  const body = (await response.json()) as ErrorBody & Partial<ListBody>;
  assert.ok(response.status >= 500, `a failed source must be a 5xx, got ${response.status}`);
  assert.equal(body.entries, undefined, "no partial entries are served");
  assert.equal(typeof body.error?.code, "string", "the error envelope is returned");
});

test("E: a failing highlight read still fails the request with a 5xx", async () => {
  seedFullNotebook();
  listHighlightsError = new Error("highlight query failed");
  const response = await GET(getRequest());
  const body = (await response.json()) as ErrorBody & Partial<ListBody>;
  assert.ok(response.status >= 500, `a failed source must be a 5xx, got ${response.status}`);
  assert.equal(body.entries, undefined, "no partial entries are served");
});

test("E: bookId, chapter and search filters apply uniformly and null-safely to the new types", async () => {
  seedFullNotebook();

  const chapter = await listIds("?chapter=3&include=captures");
  assert.ok(!chapter.ids.includes(`note:${BOOK_LEVEL_NOTE_ID}`), "chapter= never matches a null chapterNumber");
  assert.ok(!chapter.ids.includes(`capture:${CAPTURE_ID}`), "chapter= never matches an unanchored capture");
  assert.ok(chapter.ids.includes(`note:${NOTE_ID}`), "chapter= matches a first-class note on that chapter");
  assert.ok(chapter.ids.includes(`bookmark:${BOOKMARK_ID}`), "chapter= matches a first-class bookmark on that chapter");

  const book = await listIds("?bookId=atomic-habits&include=captures");
  assert.ok(!book.ids.includes(`capture:${CAPTURE_ID}`), "bookId= never matches a null bookId");
  assert.ok(book.ids.includes(`note:${BOOK_LEVEL_NOTE_ID}`), "bookId= matches a book-level note");

  const otherBook = await listIds("?bookId=deep-work");
  assert.deepEqual(otherBook.ids, [], "bookId= excludes every entry of another book");

  const search = await listIds("?search=UNANCHORED&include=captures");
  assert.deepEqual(search.ids, [`capture:${CAPTURE_ID}`], "search matches content and never throws on null titles");
});

// ── C: PATCH ──────────────────────────────────────────────────────────────────

test("C: PATCH { id: note:<uuid>, content } updates via the entry repo and returns the stored entry with a later updatedAt", async () => {
  seedEntry({ entryType: "note", entryId: NOTE_ID, content: "old", tags: ["a"] });
  const response = await PATCH(
    jsonRequest("PATCH", { id: `note:${NOTE_ID}`, content: "Make the cue obvious and easy.", tags: [] }),
  );
  const body = (await response.json()) as { entry: NotebookEntry };

  assert.equal(response.status, 200, `note PATCH must be 200, got ${JSON.stringify(body)}`);
  assert.equal(body.entry.id, `note:${NOTE_ID}`);
  assert.equal(body.entry.content, "Make the cue obvious and easy.");
  assert.deepEqual(body.entry.tags, []);
  assert.equal(body.entry.createdAt, T0, "createdAt is kept");
  assert.ok((body.entry.updatedAt ?? "") > T0, `updatedAt moves later (got ${body.entry.updatedAt})`);
  assert.equal(body.entry.mutable, true);
  assert.equal(updateNotebookNote.calls.length, 1, "the note repo is called once");
  const call = updateNotebookNote.calls[0];
  assert.ok(call, "update call recorded");
  assert.deepEqual(call.slice(0, 3), [TABLE, USER, NOTE_ID], "addressed by table, account and bare uuid");
  assert.deepEqual(call[3], { content: "Make the cue obvious and easy.", tags: [] }, "the parsed patch reaches the repo");
  assert.equal(updateHighlight.calls.length, 0, "a note never reaches the highlight update");
  assert.equal(entryRows.get(rowKey("note", NOTE_ID))?.content, "Make the cue obvious and easy.", "stored");
});

test("C: PATCH addressed by the legacy highlightId carrying a namespaced note id updates the note", async () => {
  seedEntry({ entryType: "note", entryId: NOTE_ID, content: "old" });
  const response = await PATCH(jsonRequest("PATCH", { highlightId: `note:${NOTE_ID}`, color: "blue" }));
  const body = (await response.json()) as { entry: NotebookEntry };
  assert.equal(response.status, 200, `legacy-key note PATCH must be 200, got ${JSON.stringify(body)}`);
  assert.equal(body.entry.color, "blue");
  assert.equal(updateNotebookNote.calls.length, 1, "the note repo is called");
  assert.equal(updateHighlight.calls.length, 0, "the highlight update is not called");
});

test("C: PATCH of a note with none of content/tags/snippet/anchor/color is 400 invalid_input", async () => {
  seedEntry({ entryType: "note", entryId: NOTE_ID });
  for (const body of [{ id: `note:${NOTE_ID}` }, { id: `note:${NOTE_ID}`, bookId: "other" }]) {
    const response = await PATCH(jsonRequest("PATCH", body));
    await expectError(response, 400, "invalid_input");
  }
  assert.equal(updateNotebookNote.calls.length, 0, "nothing updated");
});

test("C: PATCH of a bookmark or capture id is 400 unsupported_update", async () => {
  seedEntry({ entryType: "bookmark", entryId: BOOKMARK_ID });
  for (const id of [`bookmark:${BOOKMARK_ID}`, `capture:${CAPTURE_ID}`]) {
    const response = await PATCH(jsonRequest("PATCH", { id, content: "x" }));
    await expectError(response, 400, "unsupported_update");
  }
  assert.equal(updateNotebookNote.calls.length + updateHighlight.calls.length, 0, "nothing updated");
});

test("C: PATCH of a derived id is 409 entry_read_only and nothing changes", async () => {
  for (const id of ["note:atomic-habits:3", "bookmark:atomic-habits:3:0", "commitment:c1"]) {
    const response = await PATCH(jsonRequest("PATCH", { id, content: "x" }));
    await expectError(response, 409, "entry_read_only");
  }
  assert.equal(updateNotebookNote.calls.length + updateHighlight.calls.length, 0, "nothing updated");
});

test("C: PATCH of a well-formed note id with no row is 404 not_found", async () => {
  const response = await PATCH(jsonRequest("PATCH", { id: `note:${MISSING_ID}`, content: "x" }));
  await expectError(response, 404, "not_found");
});

test("C: PATCH of a malformed namespaced id is 400 invalid_input", async () => {
  for (const id of ["note:", "capture:not-a-uuid", "reflection:1", "highlight:a:b"]) {
    const response = await PATCH(jsonRequest("PATCH", { id, content: "x", color: "blue" }));
    await expectError(response, 400, "invalid_input");
  }
  assert.equal(updateNotebookNote.calls.length + updateHighlight.calls.length, 0, "nothing updated");
});

test("C: PATCH with a bare or highlight:-prefixed highlightId keeps today's highlight semantics", async () => {
  seedHighlight();
  for (const highlightId of [HIGHLIGHT_ID, `highlight:${HIGHLIGHT_ID}`]) {
    const response = await PATCH(jsonRequest("PATCH", { highlightId, color: "green" }));
    const body = (await response.json()) as { entry: NotebookEntry };
    assert.equal(response.status, 200, `highlight PATCH must be 200, got ${JSON.stringify(body)}`);
    assert.equal(body.entry.id, `highlight:${HIGHLIGHT_ID}`);
    assert.equal(body.entry.color, "green");
  }
  assert.deepEqual(
    updateHighlight.calls.map((call) => call.slice(0, 3)),
    [
      [TABLE, USER, HIGHLIGHT_ID],
      [TABLE, USER, HIGHLIGHT_ID],
    ],
    "the highlight update gets the bare highlight id",
  );
  assert.equal(updateNotebookNote.calls.length, 0, "the note repo is not called");

  const noField = await PATCH(jsonRequest("PATCH", { highlightId: HIGHLIGHT_ID, content: "x" }));
  await expectError(noField, 400, "invalid_input");
});

test("C: PATCH with neither id nor highlightId is 400 invalid_input", async () => {
  const response = await PATCH(jsonRequest("PATCH", { content: "x" }));
  await expectError(response, 400, "invalid_input");
});

// ── D: DELETE ─────────────────────────────────────────────────────────────────

test("D: DELETE ?id=note:<uuid> deletes the note row and returns { deleted: true }", async () => {
  seedEntry({ entryType: "note", entryId: NOTE_ID });
  const response = await DELETE(deleteRequest(`?id=${encodeURIComponent(`note:${NOTE_ID}`)}`));
  const body = await response.json();
  assert.equal(response.status, 200, `DELETE must be 200, got ${JSON.stringify(body)}`);
  assert.deepEqual(body, { deleted: true });
  assert.deepEqual(deleteNotebookEntry.calls, [[TABLE, USER, "note", NOTE_ID]]);
  assert.equal(deleteHighlight.calls.length, 0, "the note id never reaches deleteHighlight");
  assert.equal(entryRows.has(rowKey("note", NOTE_ID)), false, "the row is gone");
});

test("D: DELETE of bookmark and capture ids (also via ?highlightId=) deletes the first-class rows", async () => {
  seedEntry({ entryType: "bookmark", entryId: BOOKMARK_ID });
  seedEntry({
    entryType: "capture",
    entryId: CAPTURE_ID,
    bookId: null,
    chapterNumber: null,
    kind: "text",
    capturedAt: T0,
  });
  const a = await DELETE(deleteRequest(`?id=bookmark:${BOOKMARK_ID}`));
  const b = await DELETE(deleteRequest(`?highlightId=capture:${CAPTURE_ID}`));
  assert.equal(a.status, 200, "bookmark delete is 200");
  assert.equal(b.status, 200, "capture delete via the legacy param is 200");
  assert.deepEqual(deleteNotebookEntry.calls, [
    [TABLE, USER, "bookmark", BOOKMARK_ID],
    [TABLE, USER, "capture", CAPTURE_ID],
  ]);
  assert.equal(deleteHighlight.calls.length, 0, "deleteHighlight not called");
});

test("D: DELETE ?id=note:<book>:<n> (derived) is 409 entry_read_only and nothing changes", async () => {
  for (const id of ["note:atomic-habits:3", "bookmark:atomic-habits:3:0", "commitment:c1"]) {
    const response = await DELETE(deleteRequest(`?id=${encodeURIComponent(id)}`));
    await expectError(response, 409, "entry_read_only");
  }
  assert.equal(deleteNotebookEntry.calls.length + deleteHighlight.calls.length, 0, "nothing deleted");
});

test("D: DELETE of a well-formed first-class id with no row is 404 not_found", async () => {
  const response = await DELETE(deleteRequest(`?id=note:${MISSING_ID}`));
  await expectError(response, 404, "not_found");
});

test("D: DELETE of a malformed namespaced id is 400 invalid_input", async () => {
  for (const id of ["capture:nope", "reflection:1", "note:"]) {
    const response = await DELETE(deleteRequest(`?id=${encodeURIComponent(id)}`));
    await expectError(response, 400, "invalid_input");
  }
  const missing = await DELETE(deleteRequest(""));
  await expectError(missing, 400, "invalid_input");
  assert.equal(deleteNotebookEntry.calls.length + deleteHighlight.calls.length, 0, "nothing deleted");
});

test("D: DELETE with a bare id (or highlight:<id>) goes to the highlight delete", async () => {
  seedHighlight();
  const bare = await DELETE(deleteRequest(`?highlightId=${HIGHLIGHT_ID}`));
  assert.equal(bare.status, 200, "bare highlight delete is 200");
  assert.deepEqual(deleteHighlight.calls, [[TABLE, USER, HIGHLIGHT_ID]]);
  assert.equal(deleteNotebookEntry.calls.length, 0, "the entry repo is not called");

  seedHighlight();
  const prefixed = await DELETE(deleteRequest(`?id=highlight:${HIGHLIGHT_ID}`));
  assert.equal(prefixed.status, 200, "highlight:-prefixed delete is 200");
  assert.equal(deleteHighlight.calls[1]?.[2], HIGHLIGHT_ID, "the prefix is stripped");

  const gone = await DELETE(deleteRequest(`?id=${HIGHLIGHT_ID}`));
  await expectError(gone, 404, "not_found");
});

// ── Guard ─────────────────────────────────────────────────────────────────────

test("an inactive-account guard error is returned before any read or write", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  await expectError(await POST(jsonRequest("POST", noteBody())), 403, "account_inactive");
  await expectError(await PATCH(jsonRequest("PATCH", { id: `note:${NOTE_ID}`, content: "x" })), 403, "account_inactive");
  await expectError(await DELETE(deleteRequest(`?id=note:${NOTE_ID}`)), 403, "account_inactive");
  await expectError(await GET(getRequest()), 403, "account_inactive");
  assert.equal(firstClassWrites(), 0, "nothing written");
  assert.equal(listNotebookEntryItems.calls.length, 0, "nothing read");
  assert.equal(updateNotebookNote.calls.length + deleteNotebookEntry.calls.length, 0, "nothing changed");
});
