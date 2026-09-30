import { BookApiError } from "./errors";
import { CHAPTER_NOTES_MAX_CHARS } from "./http-guards-core";
import {
  runIdempotent,
  type IdempotencyStore,
  type RunIdempotentResult,
} from "./idempotency-core";
import {
  parseHighlightCreateInput,
  validateHighlightAnchor,
  validateHighlightColor,
  validateHighlightSnippet,
  type ParsedHighlightCreate,
} from "./notebook-highlights-core";
import type {
  BookUserNotebookEntryItem,
  HighlightAnchor,
  HighlightColor,
  NotebookCaptureKind,
  NotebookEntry,
  NotebookFirstClassEntryType,
} from "./types";

/**
 * Pure validation, projection, filtering and create orchestration for
 * first-class notebook entries: text notes, chapter bookmarks and unanchored
 * Share/Action captures (W1-BE-NOTEBOOK; CL-047, CL-100).
 *
 * No `server-only`, no AWS: the DynamoDB seam is `notebook-entry-repo.ts`, and
 * the create orchestrator takes it as an injected {@link NotebookEntryCreateStore}
 * so the uniqueness and first-write-wins rules are unit-testable in memory.
 *
 * Highlights keep their own module (`notebook-highlights-core.ts`) and their
 * existing behaviour; {@link parseNotebookCreateInput} only routes a body with
 * no `type` (or `type: "highlight"`) to the unchanged highlight parser.
 */

/** A note's text is bounded by the same cap as the chapter-state notes field. */
export const NOTEBOOK_NOTE_MAX_CHARS = CHAPTER_NOTES_MAX_CHARS;
export const NOTEBOOK_BOOK_ID_MAX_CHARS = 120;
export const NOTEBOOK_TITLE_MAX_CHARS = 300;
export const NOTEBOOK_TAGS_MAX = 20;
export const NOTEBOOK_TAG_MAX_CHARS = 50;
/** Same defensive ceiling the highlight parser applies to `chapterNumber`. */
const NOTEBOOK_CHAPTER_MAX = 100000;

/**
 * A capture is refused (400 `capture_too_large`) only when its text fields
 * together exceed 128 KiB of UTF-8. The iOS extensions refuse rows over 64 KiB
 * (`SharedExtensionKit/ExtensionOutboxWriter.swift:46-47`), so anything a
 * device already reported saved fits with room to spare.
 */
export const NOTEBOOK_CAPTURE_MAX_TEXT_BYTES = 128 * 1024;
export const NOTEBOOK_CAPTURE_KINDS: readonly NotebookCaptureKind[] = ["text", "link", "askQuery"];

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

// ── Parsed shapes ─────────────────────────────────────────────────────────────

export type ParsedNoteCreate = {
  type: "note";
  bookId: string;
  /** null = a book-level note (Ask-the-Book "save to notebook"). */
  chapterNumber: number | null;
  content: string;
  tags: string[];
  snippet?: string;
  color?: HighlightColor;
  anchor?: HighlightAnchor;
  bookTitle?: string;
  chapterTitle?: string;
};

export type ParsedBookmarkCreate = {
  type: "bookmark";
  bookId: string;
  chapterNumber: number;
  snippet?: string;
  anchor?: HighlightAnchor;
  bookTitle?: string;
  chapterTitle?: string;
};

export type ParsedCaptureCreate = {
  type: "capture";
  captureId: string;
  kind: NotebookCaptureKind;
  content: string;
  userNote?: string;
  sourceTitle?: string;
  sourceURL?: string;
  capturedAt: string;
  /** null = unanchored. */
  bookId: string | null;
  chapterNumber: number | null;
};

export type ParsedFirstClassCreate = ParsedNoteCreate | ParsedBookmarkCreate | ParsedCaptureCreate;

export type ParsedNotebookCreate =
  | { type: "highlight"; input: ParsedHighlightCreate }
  | ParsedFirstClassCreate;

export type ParsedNoteUpdate = {
  content?: string;
  tags?: string[];
  snippet?: string;
  anchor?: HighlightAnchor;
  color?: HighlightColor;
};

// ── Field validators ──────────────────────────────────────────────────────────

function invalid(message: string): BookApiError {
  return new BookApiError(400, "invalid_input", message);
}

function requireTrimmedString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw invalid(`${field} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) throw invalid(`${field} is required.`);
  if (trimmed.length > maxLength) throw invalid(`${field} is too long.`);
  return trimmed;
}

function optionalTrimmedString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireTrimmedString(value, field, maxLength);
}

function requireBookId(value: unknown): string {
  return requireTrimmedString(value, "bookId", NOTEBOOK_BOOK_ID_MAX_CHARS);
}

function isChapterNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= NOTEBOOK_CHAPTER_MAX
  );
}

function requireChapterNumber(value: unknown): number {
  if (!isChapterNumber(value)) throw invalid("chapterNumber must be a non-negative integer.");
  return value;
}

function optionalChapterNumber(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (!isChapterNumber(value)) {
    throw invalid("chapterNumber must be a non-negative integer or null.");
  }
  return value;
}

/**
 * A note's text: required, not blank, at most {@link NOTEBOOK_NOTE_MAX_CHARS}.
 * Stored verbatim (a note's own whitespace and line breaks are the user's).
 */
function requireNoteContent(value: unknown): string {
  if (typeof value !== "string") throw invalid("content must be a string.");
  if (!value.trim()) throw invalid("content is required.");
  if (value.length > NOTEBOOK_NOTE_MAX_CHARS) {
    throw invalid(`content must be at most ${NOTEBOOK_NOTE_MAX_CHARS} characters.`);
  }
  return value;
}

/** Tags: an array of ≤20 strings, each trimmed, non-empty and ≤50; deduplicated in order. */
function parseTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid("tags must be an array of strings.");
  if (value.length > NOTEBOOK_TAGS_MAX) throw invalid(`tags may hold at most ${NOTEBOOK_TAGS_MAX} items.`);
  const out: string[] = [];
  for (const raw of value) {
    const tag = requireTrimmedString(raw, "tag", NOTEBOOK_TAG_MAX_CHARS);
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function optionalSnippet(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : validateHighlightSnippet(value);
}

function optionalAnchor(value: unknown): HighlightAnchor | undefined {
  return value === undefined || value === null ? undefined : validateHighlightAnchor(value);
}

function optionalColor(value: unknown): HighlightColor | undefined {
  return value === undefined || value === null ? undefined : validateHighlightColor(value);
}

/** An optional free-text capture field: absent/null → undefined; "" → undefined; otherwise verbatim. */
function optionalCaptureText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(`${field} must be a string.`);
  return value === "" ? undefined : value;
}

function isIso8601(value: string): boolean {
  const m = ISO_8601_RE.exec(value);
  if (!m) return false;
  const [, , mo, d, h, mi, s] = m;
  if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return false;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return false;
  return !Number.isNaN(Date.parse(value));
}

function utf8Bytes(value: string | undefined): number {
  return value ? Buffer.byteLength(value, "utf8") : 0;
}

// ── Create parsers ────────────────────────────────────────────────────────────

export function parseNoteCreateInput(body: Record<string, unknown>): ParsedNoteCreate {
  const chapterNumber = optionalChapterNumber(body.chapterNumber);
  const parsed: ParsedNoteCreate = {
    type: "note",
    bookId: requireBookId(body.bookId),
    chapterNumber,
    content: requireNoteContent(body.content),
    tags: parseTags(body.tags),
  };
  const snippet = optionalSnippet(body.snippet);
  const color = optionalColor(body.color);
  const anchor = optionalAnchor(body.anchor);
  const bookTitle = optionalTrimmedString(body.bookTitle, "bookTitle", NOTEBOOK_TITLE_MAX_CHARS);
  const chapterTitle = optionalTrimmedString(body.chapterTitle, "chapterTitle", NOTEBOOK_TITLE_MAX_CHARS);
  if (snippet !== undefined) parsed.snippet = snippet;
  if (color !== undefined) parsed.color = color;
  if (anchor !== undefined) parsed.anchor = anchor;
  if (bookTitle !== undefined) parsed.bookTitle = bookTitle;
  // A book-level note has no chapter, so it can carry no chapter title.
  if (chapterTitle !== undefined && chapterNumber !== null) parsed.chapterTitle = chapterTitle;
  return parsed;
}

export function parseBookmarkCreateInput(body: Record<string, unknown>): ParsedBookmarkCreate {
  const parsed: ParsedBookmarkCreate = {
    type: "bookmark",
    bookId: requireBookId(body.bookId),
    chapterNumber: requireChapterNumber(body.chapterNumber),
  };
  const snippet = optionalSnippet(body.snippet);
  const anchor = optionalAnchor(body.anchor);
  const bookTitle = optionalTrimmedString(body.bookTitle, "bookTitle", NOTEBOOK_TITLE_MAX_CHARS);
  const chapterTitle = optionalTrimmedString(body.chapterTitle, "chapterTitle", NOTEBOOK_TITLE_MAX_CHARS);
  if (snippet !== undefined) parsed.snippet = snippet;
  if (anchor !== undefined) parsed.anchor = anchor;
  if (bookTitle !== undefined) parsed.bookTitle = bookTitle;
  if (chapterTitle !== undefined) parsed.chapterTitle = chapterTitle;
  return parsed;
}

/**
 * A Share/Action capture. Keys mirror iOS `ImportedCapture` (`id → captureId`,
 * `text → content`). Text fields are stored verbatim; the only size refusal is
 * the 128 KiB UTF-8 total ({@link NOTEBOOK_CAPTURE_MAX_TEXT_BYTES}), so no
 * capture the extension accepted (≤64 KiB) is ever refused for size.
 */
export function parseCaptureCreateInput(body: Record<string, unknown>): ParsedCaptureCreate {
  const captureId = body.captureId;
  if (typeof captureId !== "string" || !UUID_RE.test(captureId)) {
    throw invalid("captureId must be a UUID.");
  }
  const kind = body.kind;
  if (typeof kind !== "string" || !(NOTEBOOK_CAPTURE_KINDS as readonly string[]).includes(kind)) {
    throw invalid(`kind must be one of: ${NOTEBOOK_CAPTURE_KINDS.join(", ")}.`);
  }
  const content = body.content;
  if (typeof content !== "string") throw invalid("content must be a string.");
  if (!content.trim()) throw invalid("content is required.");
  const userNote = optionalCaptureText(body.userNote, "userNote");
  const sourceTitle = optionalCaptureText(body.sourceTitle, "sourceTitle");
  const sourceURL = optionalCaptureText(body.sourceURL, "sourceURL");

  const textBytes =
    utf8Bytes(content) + utf8Bytes(userNote) + utf8Bytes(sourceTitle) + utf8Bytes(sourceURL);
  if (textBytes > NOTEBOOK_CAPTURE_MAX_TEXT_BYTES) {
    throw new BookApiError(
      400,
      "capture_too_large",
      `A capture's text may total at most ${NOTEBOOK_CAPTURE_MAX_TEXT_BYTES} bytes of UTF-8.`,
    );
  }

  const capturedAt = body.capturedAt;
  if (typeof capturedAt !== "string" || !isIso8601(capturedAt)) {
    throw invalid("capturedAt must be an ISO-8601 date-time.");
  }

  const bookId =
    body.bookId === undefined || body.bookId === null ? null : requireBookId(body.bookId);
  const chapterNumber = optionalChapterNumber(body.chapterNumber);
  if (chapterNumber !== null && bookId === null) {
    throw invalid("chapterNumber requires a bookId.");
  }

  const parsed: ParsedCaptureCreate = {
    type: "capture",
    captureId,
    kind: kind as NotebookCaptureKind,
    content,
    capturedAt,
    bookId,
    chapterNumber,
  };
  if (userNote !== undefined) parsed.userNote = userNote;
  if (sourceTitle !== undefined) parsed.sourceTitle = sourceTitle;
  if (sourceURL !== undefined) parsed.sourceURL = sourceURL;
  return parsed;
}

/**
 * Dispatch a `POST /book/me/notebook` body by `type`. No `type` or
 * `"highlight"` goes to the unchanged highlight parser (Invariant 1); `note`,
 * `bookmark` and `capture` go to their parsers; every other value, including
 * `commitment`, `reflection` and non-strings, is 400 `unsupported_type`.
 */
export function parseNotebookCreateInput(body: Record<string, unknown>): ParsedNotebookCreate {
  const type = body.type;
  if (type === undefined || type === "highlight") {
    return { type: "highlight", input: parseHighlightCreateInput(body) };
  }
  switch (type) {
    case "note":
      return parseNoteCreateInput(body);
    case "bookmark":
      return parseBookmarkCreateInput(body);
    case "capture":
      return parseCaptureCreateInput(body);
    default:
      throw new BookApiError(
        400,
        "unsupported_type",
        "Only highlight, note, bookmark and capture entries can be created via this endpoint.",
      );
  }
}

/**
 * Validate a PATCH body for a first-class note: at least one of
 * content|tags|snippet|anchor|color, each validated as on create.
 */
export function parseNoteUpdateInput(body: Record<string, unknown>): ParsedNoteUpdate {
  const patch: ParsedNoteUpdate = {};
  if (body.content !== undefined) patch.content = requireNoteContent(body.content);
  if (body.tags !== undefined) patch.tags = parseTags(body.tags);
  if (body.snippet !== undefined) patch.snippet = validateHighlightSnippet(body.snippet);
  if (body.anchor !== undefined) patch.anchor = validateHighlightAnchor(body.anchor);
  if (body.color !== undefined) patch.color = validateHighlightColor(body.color);
  if (Object.keys(patch).length === 0) {
    throw invalid("Provide at least one of content, tags, snippet, anchor, or color to update.");
  }
  return patch;
}

/**
 * Apply a validated note patch. Identity and `createdAt` never change, and
 * `updatedAt` is always strictly later than the stored value, even when the
 * clock has not advanced since the last write.
 */
export function applyNoteUpdate(
  item: BookUserNotebookEntryItem,
  patch: ParsedNoteUpdate,
  now: string,
): BookUserNotebookEntryItem {
  const next: BookUserNotebookEntryItem = { ...item, tags: [...item.tags] };
  if (patch.content !== undefined) next.content = patch.content;
  if (patch.tags !== undefined) next.tags = [...patch.tags];
  if (patch.snippet !== undefined) next.snippet = patch.snippet;
  if (patch.anchor !== undefined) next.anchor = { ...patch.anchor };
  if (patch.color !== undefined) next.color = patch.color;
  next.updatedAt = laterIso(item.updatedAt, now);
  return next;
}

function laterIso(previous: string, now: string): string {
  const prev = Date.parse(previous);
  const cur = Date.parse(now);
  if (Number.isNaN(prev)) return now;
  if (Number.isNaN(cur) || cur <= prev) return new Date(prev + 1).toISOString();
  return now;
}

// ── Entry ids ─────────────────────────────────────────────────────────────────

export type NotebookEntryIdClass =
  | { kind: "first_class"; entryType: NotebookFirstClassEntryType; entryId: string }
  | { kind: "derived"; entryType: "note" | "bookmark" | "commitment" }
  | { kind: "highlight"; highlightId: string }
  | { kind: "invalid" };

const DERIVED_NOTE_RE = /^.+:\d+$/;
const DERIVED_BOOKMARK_RE = /^.+:\d+:\d+$/;

/**
 * Classify an entry id sent to PATCH or DELETE.
 * - `note|bookmark|capture:<uuid>` (no further `:`) → a first-class row.
 * - `note:<bookId>:<n>`, `bookmark:<bookId>:<n>:<i>`, `commitment:*` → derived, read-only.
 * - a bare id (no `:`) or `highlight:<id>` → a highlight (today's semantics).
 * - anything else → invalid.
 * First-class ids carry a uuid, which contains no `:`, and derived ids always end
 * in `:<integer>`, so the two shapes cannot be confused.
 */
export function classifyNotebookEntryId(id: string): NotebookEntryIdClass {
  if (!id) return { kind: "invalid" };
  const sep = id.indexOf(":");
  if (sep === -1) return { kind: "highlight", highlightId: id };
  const prefix = id.slice(0, sep);
  const rest = id.slice(sep + 1);
  if (!rest) return { kind: "invalid" };
  switch (prefix) {
    case "highlight":
      return rest.includes(":") ? { kind: "invalid" } : { kind: "highlight", highlightId: rest };
    case "commitment":
      return { kind: "derived", entryType: "commitment" };
    case "note":
      if (UUID_RE.test(rest)) return { kind: "first_class", entryType: "note", entryId: rest };
      return DERIVED_NOTE_RE.test(rest) ? { kind: "derived", entryType: "note" } : { kind: "invalid" };
    case "bookmark":
      if (UUID_RE.test(rest)) return { kind: "first_class", entryType: "bookmark", entryId: rest };
      return DERIVED_BOOKMARK_RE.test(rest)
        ? { kind: "derived", entryType: "bookmark" }
        : { kind: "invalid" };
    case "capture":
      return UUID_RE.test(rest)
        ? { kind: "first_class", entryType: "capture", entryId: rest }
        : { kind: "invalid" };
    default:
      return { kind: "invalid" };
  }
}

// ── Stored items and projection ───────────────────────────────────────────────

/**
 * Build the row a create stores. `entryId` is the server-minted uuid for a
 * note/bookmark, and must be the capture's own `captureId` for a capture.
 */
export function buildNotebookEntryItem(
  userId: string,
  input: ParsedFirstClassCreate,
  ids: { entryId: string; now: string },
): BookUserNotebookEntryItem {
  const { entryId, now } = ids;
  switch (input.type) {
    case "note": {
      const item: BookUserNotebookEntryItem = {
        userId,
        entryType: "note",
        entryId,
        bookId: input.bookId,
        bookTitle: input.bookTitle ?? null,
        chapterNumber: input.chapterNumber,
        chapterTitle: input.chapterNumber === null ? null : (input.chapterTitle ?? null),
        content: input.content,
        tags: [...input.tags],
        createdAt: now,
        updatedAt: now,
      };
      if (input.snippet !== undefined) item.snippet = input.snippet;
      if (input.color !== undefined) item.color = input.color;
      if (input.anchor !== undefined) item.anchor = { ...input.anchor };
      return item;
    }
    case "bookmark": {
      const item: BookUserNotebookEntryItem = {
        userId,
        entryType: "bookmark",
        entryId,
        bookId: input.bookId,
        bookTitle: input.bookTitle ?? null,
        chapterNumber: input.chapterNumber,
        chapterTitle: input.chapterTitle ?? null,
        content: input.snippet ?? "",
        tags: [],
        createdAt: now,
        updatedAt: now,
      };
      if (input.snippet !== undefined) item.snippet = input.snippet;
      if (input.anchor !== undefined) item.anchor = { ...input.anchor };
      return item;
    }
    case "capture": {
      const item: BookUserNotebookEntryItem = {
        userId,
        entryType: "capture",
        entryId,
        bookId: input.bookId,
        bookTitle: null,
        chapterNumber: input.chapterNumber,
        chapterTitle: null,
        content: input.content,
        tags: [],
        kind: input.kind,
        capturedAt: input.capturedAt,
        createdAt: now,
        updatedAt: now,
      };
      if (input.userNote !== undefined) item.userNote = input.userNote;
      if (input.sourceTitle !== undefined) item.sourceTitle = input.sourceTitle;
      if (input.sourceURL !== undefined) item.sourceURL = input.sourceURL;
      return item;
    }
  }
}

const FIRST_CLASS_TYPES: readonly string[] = ["note", "bookmark", "capture"];
const ITEM_OPTIONAL_KEYS = [
  "snippet",
  "color",
  "anchor",
  "kind",
  "userNote",
  "sourceTitle",
  "sourceURL",
  "capturedAt",
] as const;

/**
 * Normalise a raw DynamoDB row into a stored item, dropping PK/SK/entity.
 * Returns null for a row that is not a first-class entry (wrong or missing
 * `entryType`/`entryId`/`userId`); the repo treats that as a hard read error
 * rather than silently omitting a user's entry.
 */
export function rowToNotebookEntryItem(row: Record<string, unknown>): BookUserNotebookEntryItem | null {
  const { entryType, entryId, userId } = row;
  if (typeof entryType !== "string" || !FIRST_CLASS_TYPES.includes(entryType)) return null;
  if (typeof entryId !== "string" || !entryId || typeof userId !== "string") return null;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const item: BookUserNotebookEntryItem = {
    userId,
    entryType: entryType as NotebookFirstClassEntryType,
    entryId,
    bookId: str(row.bookId),
    bookTitle: str(row.bookTitle),
    chapterNumber: typeof row.chapterNumber === "number" ? row.chapterNumber : null,
    chapterTitle: str(row.chapterTitle),
    content: typeof row.content === "string" ? row.content : "",
    tags: Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === "string") : [],
    createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : "",
  };
  const target = item as Record<string, unknown>;
  for (const key of ITEM_OPTIONAL_KEYS) {
    if (row[key] !== undefined && row[key] !== null) target[key] = row[key];
  }
  if (
    item.entryType === "capture" &&
    (typeof item.kind !== "string" ||
      !(NOTEBOOK_CAPTURE_KINDS as readonly string[]).includes(item.kind) ||
      typeof item.capturedAt !== "string")
  ) {
    return null;
  }
  return item;
}

/**
 * Project a stored first-class entry into the shared `NotebookEntry` shape.
 * Rules (brief, "Projection rules"): absent snippet/color/anchor are omitted;
 * `bookTitle` defaults to `bookId`; `chapterTitle` defaults to `Chapter <n>` and
 * is null exactly when `chapterNumber` is null; a bookmark's `content` is its
 * snippet or "" with `tags: []`; every first-class entry is `mutable: true`.
 */
export function notebookEntryItemToNotebookEntry(item: BookUserNotebookEntryItem): NotebookEntry {
  const bookId = item.bookId ?? null;
  const chapterNumber = item.chapterNumber ?? null;
  const isBookmark = item.entryType === "bookmark";
  const entry: NotebookEntry = {
    id: `${item.entryType}:${item.entryId}`,
    type: item.entryType,
    bookId,
    bookTitle: item.bookTitle || bookId,
    chapterNumber,
    chapterTitle: chapterNumber === null ? null : item.chapterTitle || `Chapter ${chapterNumber}`,
    content: isBookmark ? (item.snippet ?? "") : item.content,
    tags: isBookmark || item.entryType === "capture" ? [] : [...item.tags],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    mutable: true,
  };
  if (item.entryType === "capture") {
    // Never invent a kind or capture time the device did not send: a capture
    // row without them is corrupt, and the read fails instead of guessing.
    if (item.kind === undefined || item.capturedAt === undefined) {
      throw new Error(`Stored capture ${item.entryId} is missing kind or capturedAt.`);
    }
    entry.kind = item.kind;
    if (item.userNote !== undefined) entry.userNote = item.userNote;
    if (item.sourceTitle !== undefined) entry.sourceTitle = item.sourceTitle;
    if (item.sourceURL !== undefined) entry.sourceURL = item.sourceURL;
    entry.capturedAt = item.capturedAt;
  } else {
    if (item.snippet !== undefined) entry.snippet = item.snippet;
    if (item.entryType === "note" && item.color !== undefined) entry.color = item.color;
    if (item.anchor !== undefined) entry.anchor = { ...item.anchor };
  }
  // Keep `mutable` last so the serialized key order matches the documented shape.
  const { mutable, ...rest } = entry;
  return { ...rest, mutable };
}

/**
 * Project stored first-class rows. Captures are returned only when the caller
 * asked for them (`include=captures`), so existing web and iOS result sets gain
 * no entry type they cannot render (Invariant 8).
 */
export function buildFirstClassNotebookEntries(
  items: readonly BookUserNotebookEntryItem[],
  options: { includeCaptures: boolean },
): NotebookEntry[] {
  const entries: NotebookEntry[] = [];
  for (const item of items) {
    if (item.entryType === "capture" && !options.includeCaptures) continue;
    entries.push(notebookEntryItemToNotebookEntry(item));
  }
  return entries;
}

/**
 * Parse the repeated/comma-separated `include` query values. Only the exact
 * token `captures` is recognised; unknown tokens are ignored.
 */
export function parseNotebookIncludes(values: readonly string[]): { captures: boolean } {
  let captures = false;
  for (const value of values) {
    for (const token of value.split(",")) {
      if (token.trim() === "captures") captures = true;
    }
  }
  return { captures };
}

// ── Filters ───────────────────────────────────────────────────────────────────

export type NotebookEntryFilters = {
  bookId?: string | null | undefined;
  chapter?: number | null | undefined;
  search?: string | null | undefined;
};

/**
 * Null-safe `bookId` / `chapter` / `search` filtering for every entry type
 * (Invariant 11). An absent filter matches everything. A null `bookId` never
 * matches `bookId=`, a null `chapterNumber` never matches `chapter=`, and a
 * null title is searched as "" instead of throwing.
 */
export function filterNotebookEntries(
  entries: readonly NotebookEntry[],
  filters: NotebookEntryFilters,
): NotebookEntry[] {
  const { bookId, chapter } = filters;
  const search = filters.search ? filters.search.toLowerCase() : "";
  return entries.filter((e) => {
    if (bookId && e.bookId !== bookId) return false;
    if (chapter !== undefined && chapter !== null) {
      if (e.chapterNumber === null || e.chapterNumber !== chapter) return false;
    }
    if (search) {
      const haystacks = [e.content, e.bookTitle ?? "", e.chapterTitle ?? ""];
      if (!haystacks.some((h) => h.toLowerCase().includes(search))) return false;
    }
    return true;
  });
}

// ── Create orchestration ──────────────────────────────────────────────────────

/**
 * Persistence seam for first-class creates (implemented over DynamoDB by
 * `createNotebookEntryStore` in notebook-entry-repo.ts).
 * - `insertNote` stores a new row (conditional on the SK being new).
 * - `insertBookmark` stores the row only if the account has no first-class
 *   bookmark on (bookId, chapterNumber); otherwise returns the existing one.
 * - `insertCapture` stores the row only if its `captureId` is new; otherwise
 *   returns the stored row unchanged (first write wins).
 */
export interface NotebookEntryCreateStore {
  insertNote(item: BookUserNotebookEntryItem): Promise<BookUserNotebookEntryItem>;
  insertBookmark(
    item: BookUserNotebookEntryItem,
  ): Promise<{ created: boolean; item: BookUserNotebookEntryItem }>;
  insertCapture(
    item: BookUserNotebookEntryItem,
  ): Promise<{ created: boolean; item: BookUserNotebookEntryItem }>;
}

export type NotebookEntryCreateResult = {
  status: 200 | 201;
  body: { entry: NotebookEntry };
};

export type NotebookEntryCreateArgs = {
  userId: string;
  input: ParsedFirstClassCreate;
  /** Mints a note/bookmark uuid; called once per execution, never for a capture. */
  mintId?: () => string;
  now?: () => string;
};

/**
 * Execute one first-class create. 201 when a row was stored; 200 with the
 * existing entry when a bookmark on the same (bookId, chapterNumber) or a
 * capture with the same `captureId` already exists (nothing new is stored).
 * The uuid is minted here, inside execution, so an idempotent replay (which
 * never executes) can never mint a second row.
 */
export async function executeNotebookEntryCreate(
  store: NotebookEntryCreateStore,
  args: NotebookEntryCreateArgs,
): Promise<NotebookEntryCreateResult> {
  const now = (args.now ?? (() => new Date().toISOString()))();
  const { input, userId } = args;

  if (input.type === "capture") {
    const item = buildNotebookEntryItem(userId, input, { entryId: input.captureId, now });
    const result = await store.insertCapture(item);
    return {
      status: result.created ? 201 : 200,
      body: { entry: notebookEntryItemToNotebookEntry(result.item) },
    };
  }

  const entryId = (args.mintId ?? (() => crypto.randomUUID()))();
  const item = buildNotebookEntryItem(userId, input, { entryId, now });
  if (input.type === "bookmark") {
    const result = await store.insertBookmark(item);
    return {
      status: result.created ? 201 : 200,
      body: { entry: notebookEntryItemToNotebookEntry(result.item) },
    };
  }
  const stored = await store.insertNote(item);
  return { status: 201, body: { entry: notebookEntryItemToNotebookEntry(stored) } };
}

/**
 * {@link executeNotebookEntryCreate} inside the shared `runIdempotent` wrapper.
 * The route passes the `notebook.post` idempotency store (the same store name
 * the highlight create uses), so a replay with the same Idempotency-Key returns
 * the first outcome and a concurrent duplicate gets `in_progress` (→ 409).
 */
export async function runNotebookEntryCreate(
  args: Omit<NotebookEntryCreateArgs, "userId"> & {
    idempotencyStore: IdempotencyStore;
    entryStore: NotebookEntryCreateStore;
    /** The account (`user.sub`): scopes the idempotency key and owns the row. */
    accountId: string;
    key: string | null | undefined;
  },
): Promise<RunIdempotentResult> {
  const { idempotencyStore, entryStore, accountId, key, ...createArgs } = args;
  return runIdempotent({
    store: idempotencyStore,
    accountId,
    key,
    execute: () => executeNotebookEntryCreate(entryStore, { ...createArgs, userId: accountId }),
  });
}
