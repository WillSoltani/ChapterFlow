/**
 * Chapter reflections: pure validation, stored-item projection and the
 * feedback hash join (W1-BE-NOTEBOOK; CL-065, OD-11).
 *
 * Red-team target J: `feedbackText` is present only when the cached
 * `reflectionHash` equals the hash of the STORED text, and items are sorted by
 * `createdAt` ascending. Reverting the hash comparison attaches stale feedback
 * to edited text; reverting the sort returns storage order.
 *
 * Every `assert.ok` carries a message: a message-less failing `assert.ok`
 * hangs `tsx --test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { isBookApiError } from "./errors";
import {
  REFLECTION_SK_PREFIX,
  reflectionChapterSkPrefix,
  reflectionFeedbackChapterSkPrefix,
  reflectionFeedbackSk,
  reflectionSk,
} from "./keys";
import {
  REFLECTION_MAX_CHARS,
  REFLECTION_MIN_LENGTH,
  buildChapterReflectionsResponse,
  buildReflectionItem,
  parseReflectionRouteParams,
  parseReflectionSubmitInput,
  reflectionFeedbackTextFor,
  reflectionIdFor,
  reflectionItemToChapterReflection,
  reflectionItemToExportRecord,
  rowToReflectionItem,
  simpleHash,
} from "./reflection-core";
import type { BookUserReflectionItem } from "./types";

const USER = "user-1";
const TEXT_A = "I stack the cue onto brushing my teeth.";
const TEXT_B = "I stack the cue onto my morning coffee instead.";

/** Verbatim copy of the hash the feedback route used before this package. */
function legacyFeedbackRouteHash(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return hash.toString(36);
}

function expectBookError(fn: () => unknown, status: number, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(isBookApiError(caught), `expected a BookApiError ${status} ${code}, got ${String(caught)}`);
  assert.equal(caught.status, status, `expected status ${status}`);
  assert.equal(caught.code, code, `expected code ${code}`);
}

function item(overrides: Partial<BookUserReflectionItem> = {}): BookUserReflectionItem {
  return {
    userId: USER,
    bookId: "atomic-habits",
    chapterNumber: 3,
    exampleId: "ex-cue-2",
    text: TEXT_A,
    createdAt: "2026-10-01T12:00:00.000Z",
    updatedAt: "2026-10-02T08:00:00.000Z",
    ...overrides,
  };
}

function feedbackRow(exampleId: string, text: string, feedbackText: string): Record<string, unknown> {
  return {
    PK: `BOOKUSER#${USER}`,
    SK: reflectionFeedbackSk("atomic-habits", 3, exampleId),
    entity: "BOOK_USER_REFLECTION_FEEDBACK",
    userId: USER,
    bookId: "atomic-habits",
    chapterNumber: 3,
    exampleId,
    reflectionHash: simpleHash(text),
    feedbackText,
  };
}

// ── The shared hash ───────────────────────────────────────────────────────────

test("simpleHash is the feedback route's original hash, so existing cache rows still match", () => {
  for (const text of ["", "a", TEXT_A, TEXT_B, "ünïcödé ✓ 🙂", "x".repeat(5000)]) {
    assert.equal(simpleHash(text), legacyFeedbackRouteHash(text), `hash of ${JSON.stringify(text.slice(0, 20))}`);
  }
  assert.equal(simpleHash(""), "0");
  assert.notEqual(simpleHash(TEXT_A), simpleHash(TEXT_B), "different texts hash differently");
});

// W8-BE-MAIN-SYNC: the feedback route writes the cache rows this join reads, so
// it must hash with this one shared simpleHash, never a second local copy.
test("the feedback route imports simpleHash from reflection-core and defines no local copy", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const src = readFileSync(
    join(process.cwd(), "app/app/api/book/me/reflections/[bookId]/[chapterNumber]/feedback/route.ts"),
    "utf8",
  );
  assert.match(
    src,
    /import\s*\{[^}]*\bsimpleHash\b[^}]*\}\s*from\s*"@\/app\/app\/api\/book\/_lib\/reflection-core"/,
    "feedback/route.ts imports simpleHash from reflection-core",
  );
  assert.equal(/function\s+simpleHash\b/.test(src), false, "feedback/route.ts defines no local simpleHash");
});

// ── Keys ──────────────────────────────────────────────────────────────────────

test("reflection and feedback SKs sit under their per-chapter prefixes and never cross chapters", () => {
  const sk = reflectionSk("atomic-habits", 3, "ex-cue-2");
  assert.ok(sk.startsWith(REFLECTION_SK_PREFIX), "reflection SK starts with the account-wide prefix");
  assert.ok(sk.startsWith(reflectionChapterSkPrefix("atomic-habits", 3)), "reflection SK under its chapter prefix");
  assert.ok(!sk.startsWith(reflectionChapterSkPrefix("atomic-habits", 30)), "chapter 3 is not under chapter 30");
  assert.ok(
    !reflectionSk("atomic-habits", 30, "x").startsWith(reflectionChapterSkPrefix("atomic-habits", 3)),
    "chapter 30 is not under chapter 3",
  );
  const fsk = reflectionFeedbackSk("atomic-habits", 3, "ex-cue-2");
  assert.ok(fsk.startsWith(reflectionFeedbackChapterSkPrefix("atomic-habits", 3)), "feedback SK under its chapter prefix");
  assert.ok(!fsk.startsWith(REFLECTION_SK_PREFIX), "feedback rows are never listed as reflections");
});

// ── Validation ────────────────────────────────────────────────────────────────

test("route params: a positive chapter is accepted (floored like the POST always did); anything else is 400 invalid_chapter", () => {
  assert.deepEqual(parseReflectionRouteParams({ bookId: "atomic-habits", chapterNumber: "3" }), {
    bookId: "atomic-habits",
    chapterNumber: 3,
  });
  assert.deepEqual(parseReflectionRouteParams({ bookId: "atomic-habits", chapterNumber: "3.7" }), {
    bookId: "atomic-habits",
    chapterNumber: 3,
  });
  for (const chapterNumber of ["0", "-1", "abc", "", "Infinity", "NaN"]) {
    expectBookError(
      () => parseReflectionRouteParams({ bookId: "atomic-habits", chapterNumber }),
      400,
      "invalid_chapter",
    );
  }
  expectBookError(() => parseReflectionRouteParams({ bookId: "", chapterNumber: "3" }), 400, "invalid_chapter");
});

test("submit input: trimmed exampleId and text; the POST's existing codes; an oversized text is refused, never truncated", () => {
  assert.deepEqual(parseReflectionSubmitInput({ exampleId: "  ex-cue-2 ", reflectionText: `  ${TEXT_A}\n` }), {
    exampleId: "ex-cue-2",
    text: TEXT_A,
  });
  expectBookError(() => parseReflectionSubmitInput({ reflectionText: TEXT_A }), 400, "invalid_example_id");
  expectBookError(() => parseReflectionSubmitInput({ exampleId: "  ", reflectionText: TEXT_A }), 400, "invalid_example_id");
  expectBookError(
    () => parseReflectionSubmitInput({ exampleId: "ex", reflectionText: "x".repeat(REFLECTION_MIN_LENGTH - 1) }),
    400,
    "empty_reflection",
  );
  expectBookError(() => parseReflectionSubmitInput({ exampleId: "ex", reflectionText: 42 }), 400, "empty_reflection");
  assert.equal(
    parseReflectionSubmitInput({ exampleId: "ex", reflectionText: "x".repeat(REFLECTION_MAX_CHARS) }).text.length,
    REFLECTION_MAX_CHARS,
  );
  expectBookError(
    () => parseReflectionSubmitInput({ exampleId: "ex", reflectionText: "x".repeat(REFLECTION_MAX_CHARS + 1) }),
    400,
    "reflection_too_long",
  );
});

// ── Stored item and projection ───────────────────────────────────────────────

test("reflectionId is opaque and stable per (bookId, chapterNumber, exampleId)", () => {
  assert.equal(reflectionIdFor("atomic-habits", 3, "ex-cue-2"), reflectionIdFor("atomic-habits", 3, "ex-cue-2"));
  const ids = new Set([
    reflectionIdFor("atomic-habits", 3, "ex-cue-2"),
    reflectionIdFor("atomic-habits", 4, "ex-cue-2"),
    reflectionIdFor("atomic-habits", 3, "ex-cue-3"),
    reflectionIdFor("deep-work", 3, "ex-cue-2"),
  ]);
  assert.equal(ids.size, 4, "each (book, chapter, example) has its own id");
});

test("buildReflectionItem stamps createdAt = updatedAt = now; the projection has exactly the documented keys in order", () => {
  const built = buildReflectionItem(
    USER,
    { bookId: "atomic-habits", chapterNumber: 3, exampleId: "ex-cue-2", text: TEXT_A },
    "2026-10-01T12:00:00.000Z",
  );
  assert.deepEqual(built, item({ updatedAt: "2026-10-01T12:00:00.000Z" }));
  const projected = reflectionItemToChapterReflection(item(), null);
  assert.deepEqual(Object.keys(projected), [
    "reflectionId",
    "bookId",
    "chapterN",
    "exampleId",
    "text",
    "createdAt",
    "updatedAt",
    "feedbackText",
  ]);
  assert.deepEqual(projected, {
    reflectionId: reflectionIdFor("atomic-habits", 3, "ex-cue-2"),
    bookId: "atomic-habits",
    chapterN: 3,
    exampleId: "ex-cue-2",
    text: TEXT_A,
    createdAt: "2026-10-01T12:00:00.000Z",
    updatedAt: "2026-10-02T08:00:00.000Z",
    feedbackText: null,
  });
});

test("rowToReflectionItem drops key attributes and refuses a malformed row (null, never a guessed item)", () => {
  const row = {
    PK: `BOOKUSER#${USER}`,
    SK: reflectionSk("atomic-habits", 3, "ex-cue-2"),
    entity: "BOOK_USER_REFLECTION",
    ...item(),
  };
  assert.deepEqual(rowToReflectionItem(row), item());
  for (const key of ["userId", "bookId", "chapterNumber", "exampleId", "text", "createdAt", "updatedAt"] as const) {
    const broken: Record<string, unknown> = { ...row };
    delete broken[key];
    assert.equal(rowToReflectionItem(broken), null, `a row without ${key} is malformed`);
  }
  assert.equal(rowToReflectionItem({ ...row, chapterNumber: "3" }), null, "a string chapterNumber is malformed");
});

// ── Target J: the feedback hash join and ordering ─────────────────────────────

test("feedbackText present only when the cached reflectionHash equals the hash of the stored text; items sorted by createdAt", () => {
  const edited = item({
    exampleId: "ex-edited",
    text: TEXT_B,
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-03T09:00:00.000Z",
  });
  const matching = item({ exampleId: "ex-match", createdAt: "2026-10-01T10:00:00.000Z" });
  const noFeedback = item({ exampleId: "ex-none", createdAt: "2026-09-30T10:00:00.000Z" });
  const feedbackRows = [
    // Feedback generated for the text BEFORE the reader edited it: stale.
    feedbackRow("ex-edited", TEXT_A, "Feedback about the old text."),
    feedbackRow("ex-match", TEXT_A, "Feedback about exactly this text."),
    // A cache row for an example with no stored reflection is ignored.
    feedbackRow("ex-orphan", TEXT_A, "Orphan feedback."),
  ];

  const { reflections } = buildChapterReflectionsResponse([matching, edited, noFeedback], feedbackRows);

  assert.deepEqual(
    reflections.map((r) => r.exampleId),
    ["ex-none", "ex-edited", "ex-match"],
    "sorted by createdAt ascending",
  );
  const byId = Object.fromEntries(reflections.map((r) => [r.exampleId, r]));
  assert.equal(byId["ex-match"]?.feedbackText, "Feedback about exactly this text.");
  assert.equal(byId["ex-edited"]?.feedbackText, null, "stale feedback is never attached to edited text");
  assert.equal(byId["ex-none"]?.feedbackText, null);
  assert.equal(reflections.length, 3, "an orphan feedback row adds no item");
});

test("the join refuses empty or non-string feedback and a missing hash, like the feedback route's cache check", () => {
  const stored = item();
  assert.equal(reflectionFeedbackTextFor(stored, null), null);
  assert.equal(reflectionFeedbackTextFor(stored, { ...feedbackRow("ex-cue-2", TEXT_A, "") }), null, "empty text");
  assert.equal(
    reflectionFeedbackTextFor(stored, { ...feedbackRow("ex-cue-2", TEXT_A, "x"), feedbackText: 7 }),
    null,
    "non-string text",
  );
  const { reflectionHash: _dropped, ...noHash } = feedbackRow("ex-cue-2", TEXT_A, "Some feedback.");
  assert.equal(reflectionFeedbackTextFor(stored, noHash), null, "no hash");
  assert.equal(reflectionFeedbackTextFor(stored, feedbackRow("ex-cue-2", TEXT_A, "Some feedback.")), "Some feedback.");
});

test("equal createdAt values sort deterministically by exampleId; an empty chapter is an empty list", () => {
  const t = "2026-10-01T12:00:00.000Z";
  const { reflections } = buildChapterReflectionsResponse(
    [item({ exampleId: "b", createdAt: t }), item({ exampleId: "a", createdAt: t })],
    [],
  );
  assert.deepEqual(reflections.map((r) => r.exampleId), ["a", "b"]);
  assert.deepEqual(buildChapterReflectionsResponse([], []), { reflections: [] });
});

test("the export record carries the stored reflection and no feedback claim", () => {
  assert.deepEqual(reflectionItemToExportRecord(item()), {
    reflectionId: reflectionIdFor("atomic-habits", 3, "ex-cue-2"),
    bookId: "atomic-habits",
    chapterNumber: 3,
    exampleId: "ex-cue-2",
    text: TEXT_A,
    createdAt: "2026-10-01T12:00:00.000Z",
    updatedAt: "2026-10-02T08:00:00.000Z",
  });
});
