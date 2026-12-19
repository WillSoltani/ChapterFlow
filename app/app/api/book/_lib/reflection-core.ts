import { BookApiError } from "./errors";
import type { BookUserReflectionItem, ChapterReflectionItem } from "./types";

/**
 * Pure validation, stored-item projection and the AI-feedback hash join for
 * chapter reflections (W1-BE-NOTEBOOK; CL-065, OD-11).
 *
 * No `server-only`, no AWS: the DynamoDB seam is `reflection-repo.ts`. The
 * builders here are what `GET` and `POST /book/me/reflections/{bookId}/{chapterNumber}`
 * serialize, and what the native contract registry executes for its fixtures.
 */

/**
 * Minimum trimmed reflection length before a reflection counts (and earns IP).
 * Matches the AI-feedback route's "short_reflection" threshold, so a non-empty
 * reflection has the same definition everywhere.
 */
export const REFLECTION_MIN_LENGTH = 20;

/**
 * Upper bound on a stored reflection. The POST now persists the text, and a
 * DynamoDB item is capped at 400 KB, so an unbounded body would fail the write
 * with an opaque 500. 20000 characters (the notebook note cap) is at most
 * ~60 KB of UTF-8 and far beyond any reflection prompt; a longer text is
 * refused with 400 `reflection_too_long`, never silently truncated.
 */
export const REFLECTION_MAX_CHARS = 20000;

/**
 * The hash that keys cached AI feedback to the exact reflection text it was
 * generated for. Moved verbatim from the feedback route, which still writes
 * `reflectionHash = simpleHash(trimmed text)` with it; the reflections GET
 * compares against the same function, so the two can never disagree.
 */
export function simpleHash(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

export type ReflectionRouteParams = { bookId: string; chapterNumber: number };

/**
 * Validate the `{bookId}/{chapterNumber}` path segments exactly as the POST
 * always has: a non-empty bookId and a finite chapter ≥ 1, floored. Anything
 * else is 400 `invalid_chapter`.
 */
export function parseReflectionRouteParams(params: {
  bookId?: string | undefined;
  chapterNumber?: string | undefined;
}): ReflectionRouteParams {
  const bookId = params.bookId ?? "";
  const chapterNum = Number(params.chapterNumber);
  if (!bookId || !Number.isFinite(chapterNum) || chapterNum < 1) {
    throw new BookApiError(400, "invalid_chapter", "Invalid chapter number.");
  }
  return { bookId, chapterNumber: Math.floor(chapterNum) };
}

export type ParsedReflectionSubmit = { exampleId: string; text: string };

/**
 * Validate a reflection submit body `{ exampleId, reflectionText }`. Both are
 * trimmed; the trimmed text is what is stored and what the feedback route
 * hashes. The actual text, never a client-supplied length, decides whether the
 * reader wrote something.
 */
export function parseReflectionSubmitInput(body: Record<string, unknown>): ParsedReflectionSubmit {
  const exampleId = typeof body.exampleId === "string" ? body.exampleId.trim() : "";
  const text = typeof body.reflectionText === "string" ? body.reflectionText.trim() : "";
  if (!exampleId) {
    throw new BookApiError(400, "invalid_example_id", "exampleId is required.");
  }
  if (text.length < REFLECTION_MIN_LENGTH) {
    throw new BookApiError(
      400,
      "empty_reflection",
      `Reflection must be at least ${REFLECTION_MIN_LENGTH} characters.`,
    );
  }
  if (text.length > REFLECTION_MAX_CHARS) {
    throw new BookApiError(
      400,
      "reflection_too_long",
      `Reflection must be at most ${REFLECTION_MAX_CHARS} characters.`,
    );
  }
  return { exampleId, text };
}

/**
 * Opaque id of the one reflection per (bookId, chapterNumber, exampleId). It is
 * the same triple the flow-point award uses as its `sourceId`, so it is stable
 * across edits. Clients must treat it as opaque.
 */
export function reflectionIdFor(bookId: string, chapterNumber: number, exampleId: string): string {
  return `${bookId}:${chapterNumber}:${exampleId}`;
}

/** The stored item a first submission creates (`createdAt = updatedAt = now`). */
export function buildReflectionItem(
  userId: string,
  input: { bookId: string; chapterNumber: number; exampleId: string; text: string },
  now: string,
): BookUserReflectionItem {
  return {
    userId,
    bookId: input.bookId,
    chapterNumber: input.chapterNumber,
    exampleId: input.exampleId,
    text: input.text,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Normalise a raw DynamoDB row into a stored item, dropping PK/SK/entity.
 * Returns null for a malformed row; the repo turns that into a failed read,
 * so a reader's reflection is never silently omitted.
 */
export function rowToReflectionItem(row: Record<string, unknown>): BookUserReflectionItem | null {
  const { userId, bookId, chapterNumber, exampleId, text, createdAt, updatedAt } = row;
  if (
    typeof userId !== "string" ||
    typeof bookId !== "string" ||
    typeof chapterNumber !== "number" ||
    !Number.isFinite(chapterNumber) ||
    typeof exampleId !== "string" ||
    typeof text !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string"
  ) {
    return null;
  }
  return { userId, bookId, chapterNumber, exampleId, text, createdAt, updatedAt };
}

/**
 * The cached AI feedback for a stored reflection, or null. It is returned only
 * when the cache row was generated for exactly the stored text (its
 * `reflectionHash` equals `simpleHash(item.text)`) and holds non-empty text,
 * the same check the feedback route applies before serving its cache. Feedback
 * for text the reader has since changed is never shown.
 */
export function reflectionFeedbackTextFor(
  item: BookUserReflectionItem,
  feedbackRow: Record<string, unknown> | null | undefined,
): string | null {
  if (!feedbackRow) return null;
  const { feedbackText, reflectionHash } = feedbackRow;
  if (typeof feedbackText !== "string" || !feedbackText) return null;
  if (typeof reflectionHash !== "string" || reflectionHash !== simpleHash(item.text)) return null;
  return feedbackText;
}

/** Project a stored reflection (plus its chapter's feedback cache row, if any). */
export function reflectionItemToChapterReflection(
  item: BookUserReflectionItem,
  feedbackRow: Record<string, unknown> | null | undefined,
): ChapterReflectionItem {
  return {
    reflectionId: reflectionIdFor(item.bookId, item.chapterNumber, item.exampleId),
    bookId: item.bookId,
    chapterN: item.chapterNumber,
    exampleId: item.exampleId,
    text: item.text,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    feedbackText: reflectionFeedbackTextFor(item, feedbackRow),
  };
}

/**
 * The `GET /book/me/reflections/{bookId}/{chapterNumber}` body. `items` are the
 * chapter's stored reflections and `feedbackRows` that chapter's feedback cache
 * rows (joined by `exampleId`). Items are sorted by `createdAt` ascending,
 * ties by `exampleId`. An empty list means the account has no stored
 * reflection for the chapter; a failed read never reaches this builder.
 */
export function buildChapterReflectionsResponse(
  items: readonly BookUserReflectionItem[],
  feedbackRows: readonly Record<string, unknown>[],
): { reflections: ChapterReflectionItem[] } {
  const feedbackByExample = new Map<string, Record<string, unknown>>();
  for (const row of feedbackRows) {
    if (typeof row.exampleId === "string") feedbackByExample.set(row.exampleId, row);
  }
  const sorted = [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.exampleId !== b.exampleId) return a.exampleId < b.exampleId ? -1 : 1;
    return 0;
  });
  return {
    reflections: sorted.map((item) =>
      reflectionItemToChapterReflection(item, feedbackByExample.get(item.exampleId)),
    ),
  };
}

/** One `reflections` record of the account export: the stored text, no feedback claim. */
export function reflectionItemToExportRecord(item: BookUserReflectionItem): {
  reflectionId: string;
  bookId: string;
  chapterNumber: number;
  exampleId: string;
  text: string;
  createdAt: string;
  updatedAt: string;
} {
  return {
    reflectionId: reflectionIdFor(item.bookId, item.chapterNumber, item.exampleId),
    bookId: item.bookId,
    chapterNumber: item.chapterNumber,
    exampleId: item.exampleId,
    text: item.text,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}
