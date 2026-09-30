/**
 * W1-BE-NOTEBOOK — first-class notebook entries against DynamoDB Local
 * (integration; CL-047, CL-100).
 *
 * Drives the REAL notebook-entry-repo + notebook-entries-core against DynamoDB
 * Local (loopback only: `assertLoopbackEndpoint` refuses anything else) and
 * proves the uniqueness rules that only DynamoDB conditions can enforce:
 *  - a second bookmark create for the same (bookId, chapterNumber) returns 200
 *    with the FIRST entry and stores one row (red-team F);
 *  - a repeated capture with the same captureId returns 200 with the stored
 *    entry unchanged, first write wins (red-team H);
 *  - deleting a bookmark frees its chapter, list paginates to completion, and
 *    a note update moves updatedAt later;
 *  - the account export's notebook reader returns highlights plus first-class
 *    entries across pages (Invariant 15);
 *  - the chapter-reflection repo (stage 3; CL-065) stores one row per example
 *    where the latest text wins and createdAt is kept (`text` is a DynamoDB
 *    reserved word), lists per chapter with the feedback cache rows the GET
 *    joins, and exports every reflection of the account.
 *
 * `.itest.ts` suffix so the `*.test.ts` glob (`npm test`) does NOT pick it up;
 * run via `npm run test:integration` (DynamoDB Local service container in CI).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { installServerOnlyShim } from "@/tests/_lib/server-only-shim";
import {
  makeAdminClient,
  createBookTable,
  dropTableIfExists,
  assertLoopbackEndpoint,
} from "@/tests/_lib/dynamo-local";
import { reflectionFeedbackSk } from "./keys";

// ── Env MUST be set before importing any module that constructs an AWS client ──
// A table of our own (see notebook-read.itest.ts): tsx --test runs each file in
// its own process, so overriding BOOK_TABLE_NAME stays local to this file.
const TABLE_NAME = "ChapterFlowApp-notebook-entry-itest";
process.env.BOOK_TABLE_NAME = TABLE_NAME;
process.env.AWS_REGION ||= "us-east-1";
process.env.AWS_ENDPOINT_URL_DYNAMODB ||= "http://127.0.0.1:8000";
process.env.AWS_ACCESS_KEY_ID ||= "dummy";
process.env.AWS_SECRET_ACCESS_KEY ||= "dummy";

type RepoModule = typeof import("./notebook-entry-repo");
type CoreModule = typeof import("./notebook-entries-core");
type HighlightRepoModule = typeof import("./notebook-highlight-repo");
type ReflectionRepoModule = typeof import("./reflection-repo");
type ReflectionCoreModule = typeof import("./reflection-core");
type FeedbackRepoModule = typeof import("./reflection-feedback-repo");

let repo: RepoModule;
let core: CoreModule;
let highlightRepo: HighlightRepoModule;
let reflectionRepo: ReflectionRepoModule;
let reflectionCore: ReflectionCoreModule;
let feedbackRepo: FeedbackRepoModule;

const adminClient = makeAdminClient();

before(async () => {
  assertLoopbackEndpoint();
  await createBookTable(adminClient, TABLE_NAME);

  const restore = installServerOnlyShim();
  repo = await import("./notebook-entry-repo");
  core = await import("./notebook-entries-core");
  highlightRepo = await import("./notebook-highlight-repo");
  reflectionRepo = await import("./reflection-repo");
  reflectionCore = await import("./reflection-core");
  feedbackRepo = await import("./reflection-feedback-repo");
  restore();
});

after(async () => {
  await dropTableIfExists(adminClient, TABLE_NAME);
  adminClient.destroy();
});

const CAPTURE_ID = "5E2B8C1A-7D4F-4A3B-9C6E-1F0D2B3A4C5D";

test("second bookmark create for the same (bookId, chapterNumber) returns 200 with the first entry's id and stores one row", async () => {
  const userId = "itest-bookmark-user";
  const store = repo.createNotebookEntryStore(TABLE_NAME);
  const input = core.parseBookmarkCreateInput({
    type: "bookmark",
    bookId: "atomic-habits",
    chapterNumber: 3,
    snippet: "Where I stopped.",
  });

  const first = await core.executeNotebookEntryCreate(store, { userId, input });
  const second = await core.executeNotebookEntryCreate(store, { userId, input });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.entry.id, first.body.entry.id);
  assert.deepEqual(second.body.entry, first.body.entry);

  const rows = await repo.listNotebookEntryItems(TABLE_NAME, userId);
  assert.equal(rows.length, 1, "exactly one bookmark row is stored (the marker is not an entry row)");

  // Concurrent creates on a fresh chapter: exactly one row, every caller sees it.
  const concurrentInput = { ...input, chapterNumber: 9 };
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      core.executeNotebookEntryCreate(store, { userId, input: concurrentInput }),
    ),
  );
  assert.equal(results.filter((r) => r.status === 201).length, 1);
  assert.equal(new Set(results.map((r) => r.body.entry.id)).size, 1);
  assert.equal((await repo.listNotebookEntryItems(TABLE_NAME, userId)).length, 2);

  // Deleting the bookmark frees the chapter for a new one.
  const [, bookmarkId] = first.body.entry.id.split(":");
  await repo.deleteNotebookEntry(TABLE_NAME, userId, "bookmark", bookmarkId!);
  const again = await core.executeNotebookEntryCreate(store, { userId, input });
  assert.equal(again.status, 201);
  assert.notEqual(again.body.entry.id, first.body.entry.id);

  await assert.rejects(
    repo.deleteNotebookEntry(TABLE_NAME, userId, "bookmark", bookmarkId!),
    (err: unknown) => (err as { status?: number; code?: string }).status === 404 &&
      (err as { code?: string }).code === "not_found",
  );
});

test("repeat capture with the same captureId returns 200 and the stored entry unchanged (first write wins)", async () => {
  const userId = "itest-capture-user";
  const store = repo.createNotebookEntryStore(TABLE_NAME);
  const body = {
    type: "capture",
    captureId: CAPTURE_ID,
    kind: "link",
    content: "https://example.com/article",
    sourceTitle: "An article",
    sourceURL: "https://example.com/article",
    capturedAt: "2026-10-01T11:58:00Z",
  };

  const first = await core.executeNotebookEntryCreate(store, {
    userId,
    input: core.parseCaptureCreateInput(body),
  });
  const repeat = await core.executeNotebookEntryCreate(store, {
    userId,
    input: core.parseCaptureCreateInput({ ...body, content: "changed on retry", kind: "text" }),
  });

  assert.equal(first.status, 201);
  assert.equal(first.body.entry.id, `capture:${CAPTURE_ID}`);
  assert.equal(repeat.status, 200);
  assert.deepEqual(repeat.body.entry, first.body.entry);

  const rows = await repo.listNotebookEntryItems(TABLE_NAME, userId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.content, "https://example.com/article");
  assert.equal(rows[0]!.kind, "link");

  // A 64 KiB extension-sized capture round-trips.
  const big = "a".repeat(64 * 1024);
  const bigId = "7A1B2C3D-4E5F-4061-8273-94A5B6C7D8E9";
  const stored = await core.executeNotebookEntryCreate(store, {
    userId,
    input: core.parseCaptureCreateInput({ ...body, captureId: bigId, content: big }),
  });
  assert.equal(stored.status, 201);
  const fetched = await repo.getNotebookEntryItem(TABLE_NAME, userId, "capture", bigId);
  assert.equal(fetched?.content.length, 64 * 1024);
});

test("note create, update and delete round-trip; list paginates past one 1MB page", async () => {
  const userId = "itest-note-user";
  const store = repo.createNotebookEntryStore(TABLE_NAME);

  const created = await core.executeNotebookEntryCreate(store, {
    userId,
    input: core.parseNoteCreateInput({ type: "note", bookId: "atomic-habits", content: "Book-level idea." }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.entry.chapterNumber, null);
  const noteId = created.body.entry.id.slice("note:".length);

  const updated = await repo.updateNotebookNote(TABLE_NAME, userId, noteId, { content: "Edited.", tags: ["x"] });
  assert.equal(updated.content, "Edited.");
  assert.deepEqual(updated.tags, ["x"]);
  assert.ok(
    Date.parse(updated.updatedAt) > Date.parse(created.body.entry.updatedAt!),
    "a note update moves updatedAt later",
  );
  const reread = await repo.getNotebookEntryItem(TABLE_NAME, userId, "note", noteId);
  assert.equal(reread?.content, "Edited.");

  await assert.rejects(
    repo.updateNotebookNote(TABLE_NAME, userId, "00000000-0000-4000-8000-000000000000", { content: "x" }),
    (err: unknown) => (err as { status?: number }).status === 404,
  );

  await repo.deleteNotebookEntry(TABLE_NAME, userId, "note", noteId);
  assert.equal(await repo.getNotebookEntryItem(TABLE_NAME, userId, "note", noteId), null);
  await assert.rejects(
    repo.deleteNotebookEntry(TABLE_NAME, userId, "note", noteId),
    (err: unknown) => (err as { status?: number }).status === 404,
  );

  // ~300 notes of ~4KB each exceed one 1MB Query page.
  const pageUser = "itest-note-pagination-user";
  const filler = "x".repeat(4000);
  const COUNT = 300;
  for (let i = 0; i < COUNT; i++) {
    await core.executeNotebookEntryCreate(store, {
      userId: pageUser,
      input: core.parseNoteCreateInput({ type: "note", bookId: "atomic-habits", chapterNumber: 1, content: filler }),
    });
  }
  const all = await repo.listNotebookEntryItems(TABLE_NAME, pageUser);
  assert.equal(all.length, COUNT, `expected all ${COUNT} note rows, got ${all.length} (truncated at a 1MB page?)`);

  // The account export reads highlights plus every first-class entry, across pages.
  await highlightRepo.createHighlight(TABLE_NAME, {
    userId: pageUser,
    highlightId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    bookId: "atomic-habits",
    bookTitle: "Atomic Habits",
    chapterNumber: 3,
    chapterTitle: "The Habit Loop",
    color: "yellow",
    snippet: "The cue triggers the brain",
    anchor: { variant: "standard", tone: "direct", blockType: "paragraph", blockIndex: 2, startChar: 10, endChar: 42 },
    createdAt: "",
    updatedAt: "",
  });
  const exported = await repo.exportAllNotebookEntries(TABLE_NAME, pageUser);
  assert.equal(exported.length, COUNT + 1, `export must carry every entry, got ${exported.length}`);
  assert.equal(exported.filter((e) => e.type === "highlight").length, 1, "the highlight is exported");
  assert.equal(exported.filter((e) => e.type === "note").length, COUNT, "every note is exported");
  assert.ok(
    exported.every((e, i) => i === 0 || exported[i - 1]!.createdAt <= e.createdAt),
    "export entries are oldest first",
  );
});

test("reflection upsert keeps createdAt and stores the latest text; chapter list, feedback join and export", async () => {
  const userId = "itest-reflection-user";
  const textA = "I stack the cue onto brushing my teeth.";
  const textB = "I stack the cue onto my morning coffee instead.";
  const base = { userId, bookId: "atomic-habits", chapterNumber: 3, exampleId: "ex-cue-2" };

  const first = await reflectionRepo.upsertReflection(TABLE_NAME, { ...base, text: textA, now: "2026-10-01T12:00:00.000Z" });
  assert.deepEqual(first, { ...base, text: textA, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z" });
  const second = await reflectionRepo.upsertReflection(TABLE_NAME, { ...base, text: textB, now: "2026-10-02T08:00:00.000Z" });
  assert.deepEqual(
    second,
    { ...base, text: textB, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-02T08:00:00.000Z" },
    "latest text wins and createdAt is kept",
  );
  await reflectionRepo.upsertReflection(TABLE_NAME, { ...base, chapterNumber: 30, text: textA, now: "2026-10-03T08:00:00.000Z" });

  const chapter = await reflectionRepo.listChapterReflectionItems(TABLE_NAME, userId, "atomic-habits", 3);
  assert.deepEqual(chapter, [second], "one row for the example, and chapter 30 is not listed under chapter 3");

  // Feedback cached by the feedback route for the FIRST text, and for another chapter.
  for (const [chapterNumber, text] of [[3, textA], [4, textB]] as const) {
    await feedbackRepo.putReflectionFeedbackCache(TABLE_NAME, {
      userId,
      bookId: "atomic-habits",
      chapterNumber,
      exampleId: "ex-cue-2",
      feedbackSk: reflectionFeedbackSk("atomic-habits", chapterNumber, "ex-cue-2"),
      reflectionHash: reflectionCore.simpleHash(text),
      feedbackText: `Feedback for chapter ${chapterNumber}.`,
      model: "itest",
      now: "2026-10-01T12:30:00.000Z",
      ttlEpochSeconds: Math.floor(Date.now() / 1000) + 86400,
    });
  }
  const feedbackRows = await reflectionRepo.listChapterReflectionFeedbackRows(TABLE_NAME, userId, "atomic-habits", 3);
  assert.equal(feedbackRows.length, 1, "only chapter 3's feedback row");
  const { reflections } = reflectionCore.buildChapterReflectionsResponse(chapter, feedbackRows);
  assert.equal(reflections[0]?.text, textB);
  assert.equal(reflections[0]?.feedbackText, null, "feedback for the replaced text is not attached");

  const exported = await reflectionRepo.exportAllReflectionItems(TABLE_NAME, userId);
  assert.equal(exported.length, 2, "every stored reflection of the account, and no feedback row");
});
