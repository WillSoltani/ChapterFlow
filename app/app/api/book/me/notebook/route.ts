import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import {
  bookErr,
  bookOk,
  requireBodyObject,
  requireString,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { queryChapterStatesForNotebook } from "@/app/app/api/book/_lib/book-state-repo";
import { queryCommitmentItemsForNotebook } from "@/app/app/api/book/_lib/commitment-repo";
import { loadNotebookReads } from "@/app/app/api/book/_lib/notebook-read-core";
import {
  buildFirstClassNotebookEntries,
  classifyNotebookEntryId,
  filterNotebookEntries,
  notebookEntryItemToNotebookEntry,
  parseNotebookCreateInput,
  parseNotebookIncludes,
  parseNoteUpdateInput,
  runNotebookEntryCreate,
  type NotebookEntryIdClass,
} from "@/app/app/api/book/_lib/notebook-entries-core";
import {
  createNotebookEntryStore,
  deleteNotebookEntry,
  listNotebookEntryItems,
  updateNotebookNote,
} from "@/app/app/api/book/_lib/notebook-entry-repo";
import { buildChapterStateNotebookEntries } from "@/app/app/api/book/_lib/notebook-entries";
import { paginateArray, parseListPaginationParams } from "@/app/app/api/book/_lib/list-pagination-core";
import {
  buildHighlightNotebookEntries,
  highlightItemToNotebookEntry,
  parseHighlightUpdateInput,
} from "@/app/app/api/book/_lib/notebook-highlights-core";
import {
  createHighlight,
  deleteHighlight,
  listHighlights,
  updateHighlight,
} from "@/app/app/api/book/_lib/notebook-highlight-repo";
import {
  IDEMPOTENCY_HEADER,
  runIdempotent,
  type RunIdempotentResult,
} from "@/app/app/api/book/_lib/idempotency-core";
import { createDynamoIdempotencyStore } from "@/app/app/api/book/_lib/idempotency-repo";
import type { BookUserHighlightItem, NotebookEntry } from "@/app/app/api/book/_lib/types";

export const runtime = "nodejs";

// WS4-004: default/max page size for `?limit=&cursor=`. Deliberately generous
// — unlike saved.get (whose `savedBookIds` iOS treats as the complete
// authoritative set and so must never cap by default), notebook.get's
// `entries` becomes the current PAGE below, so a too-small default would be a
// real regression for any account with more than one page of notes/
// bookmarks/commitments/highlights. Sized well past any realistic account so
// `entries` is unaffected in practice; the cap only engages for outliers.
const NOTEBOOK_DEFAULT_PAGE_SIZE = 500;
const NOTEBOOK_MAX_PAGE_SIZE = 2000;

/** Parse an optional integer `chapter` query param; null when absent/invalid. */
function parseChapterFilter(url: URL): number | null {
  const raw = url.searchParams.get("chapter");
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

async function safeJson(req: Request): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    raw = {};
  }
  return requireBodyObject(raw);
}

export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    const url = new URL(req.url);
    const bookIdFilter = url.searchParams.get("bookId");
    const chapterFilter = parseChapterFilter(url);
    const searchFilter = url.searchParams.get("search")?.toLowerCase();
    // W1-BE-NOTEBOOK (Invariant 8): captures are returned only on request.
    const includes = parseNotebookIncludes(url.searchParams.getAll("include"));

    // WS4-009: the reads below are independent (no read depends on another's
    // result), so fan them out concurrently instead of paying each one's full
    // round-trip serially. W1-BE-NOTEBOOK adds the first-class notebook-entry
    // read (notes, bookmarks, captures) to the same fail-together fan-out.
    const {
      chapterStates: chapterStatesItems,
      commitments: commitmentItems,
      highlights,
      notebookEntries,
    } = await loadNotebookReads({
      chapterStates: () => queryChapterStatesForNotebook(tableName, user.sub),
      commitments: () => queryCommitmentItemsForNotebook(tableName, user.sub),
      highlights: () => listHighlights(tableName, user.sub),
      notebookEntries: () => listNotebookEntryItems(tableName, user.sub),
    });

    const entries: NotebookEntry[] = [];

    for (const item of chapterStatesItems) {
      const state = item.state as Record<string, unknown> | undefined;
      if (!state) continue;

      const sk = item.SK as string;
      const bookId = (item.bookId as string) || sk.split("#")[1] || "";
      const chapterNumber = Number(item.chapterNumber ?? 0);
      const bookTitle = (item.bookTitle as string) || bookId;
      const chapterTitle = (item.chapterTitle as string) || `Chapter ${chapterNumber}`;

      if (bookIdFilter && bookId !== bookIdFilter) continue;

      // Notes + bookmarked takeaways. Bookmarks read the takeaway TEXT map
      // (bookmarkedTakeawayTexts), not the numeric-index array, which the route
      // previously mis-read as strings and silently dropped. See
      // notebook-entries.ts for the projection + back-compat notes.
      entries.push(
        ...buildChapterStateNotebookEntries(state, {
          bookId,
          bookTitle,
          chapterNumber,
          chapterTitle,
          createdAt: (item.updatedAt as string) || (item.createdAt as string) || "",
        }),
      );
    }

    // Commitments → follow-through reflections (read above, fanned out with
    // the chapter-state and highlight reads).
    for (const item of commitmentItems) {
      const reflection = item.followThroughReflection as string | null;
      if (!reflection) continue;

      const bookId = item.bookId as string;
      if (bookIdFilter && bookId !== bookIdFilter) continue;

      entries.push({
        id: `commitment:${item.commitmentId}`,
        type: "commitment",
        bookId,
        bookTitle: bookId,
        chapterNumber: item.chapterNumber as number,
        chapterTitle: `Chapter ${item.chapterNumber}`,
        content: `${item.ifThenPlan}\n\nFollow-through: ${reflection}`,
        tags: [],
        createdAt: (item.followThroughSubmittedAt as string) || "",
        // Derived from a commitment's follow-through: read-only (Invariant 9).
        mutable: false,
      });
    }

    // Reader highlights (Feature B6) — first-class user-created entries, filtered
    // by book/chapter exactly like the derived types above (read above, fanned
    // out with the chapter-state and commitment reads).
    entries.push(
      ...buildHighlightNotebookEntries(highlights, {
        bookId: bookIdFilter,
        chapter: chapterFilter,
      }),
    );

    // First-class notes, bookmarks and (only with include=captures) captures.
    entries.push(
      ...buildFirstClassNotebookEntries(notebookEntries, { includeCaptures: includes.captures }),
    );

    // Apply the bookId / chapter / search filters uniformly to every entry type.
    // Null-safe: a null bookId or chapterNumber never matches its filter, and a
    // null title never throws (Invariant 11). Absent params are no-ops, so
    // existing callers see unchanged results.
    const filtered = filterNotebookEntries(entries, {
      bookId: bookIdFilter,
      chapter: chapterFilter,
      search: searchFilter,
    });

    // Sort by date descending
    filtered.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

    // WS4-004: `?limit=&cursor=` pagination, additive alongside the existing
    // entries/totalCount keys (NotebookResponse / NotebookClient.tsx keep
    // reading `entries` unchanged for any account within one page).
    const params = parseListPaginationParams(url, {
      defaultLimit: NOTEBOOK_DEFAULT_PAGE_SIZE,
      maxLimit: NOTEBOOK_MAX_PAGE_SIZE,
    });
    const page = paginateArray(filtered, { limit: params.limit, cursor: params.cursor });

    return bookOk({
      entries: page.items,
      items: page.items,
      totalCount: filtered.length,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    });
  });
}

// ── Notebook mutations ────────────────────────────────────────────────────────
//
// POST creates a highlight (Feature B6) or, since W1-BE-NOTEBOOK, a first-class
// note, bookmark or capture (CL-047, CL-100). PATCH edits a highlight or a
// first-class note; DELETE removes a highlight or a first-class row. Entries
// derived from chapter state or commitments are read-only. All three flow
// through `withBookApiErrors`, which auto-runs the same-origin/CSRF guard for
// cookie-authed browser calls and skips it for the native iOS client's
// Bearer-authenticated requests.

/**
 * PATCH/DELETE address an entry by its namespaced id. Derived entries
 * (`note:<bookId>:<n>`, `bookmark:<bookId>:<n>:<i>`, `commitment:*`) are
 * projections of other records, so they answer 409 `entry_read_only`; an id of
 * no known shape answers 400 `invalid_input`. Nothing is read or written first.
 */
function refuseUnaddressable(
  target: Extract<NotebookEntryIdClass, { kind: "derived" } | { kind: "invalid" }>,
  field: string,
): never {
  if (target.kind === "derived") {
    throw new BookApiError(
      409,
      "entry_read_only",
      "This notebook entry is derived from your reading or commitments and cannot be edited or deleted here.",
    );
  }
  throw new BookApiError(400, "invalid_input", `${field} is not a notebook entry id.`);
}

export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    const body = await safeJson(req);
    // Dispatch on `type`: absent or "highlight" → the unchanged highlight
    // parser; note/bookmark/capture → their parsers; anything else → 400
    // unsupported_type. Validation throws here, before any idempotency
    // reservation or write, so a refused body stores nothing.
    const parsed = parseNotebookCreateInput(body);

    // Idempotent create (WP-IDEMPOTENCY-01 / CF2-022). The native client stamps
    // every notebook create with a stable mutation id (`Idempotency-Key`),
    // exactly as it does for POST /book/me/commitments. A retried POST carrying
    // the same (account, key) — e.g. a dropped 200 leaving the outbox row
    // un-removed so a later drain re-dispatches the SAME journal entry —
    // replays the first outcome instead of minting a SECOND row
    // (`crypto.randomUUID()` is fresh per attempt, so `attribute_not_exists(SK)`
    // cannot dedupe a retry on its own). Every type shares the `notebook.post`
    // store, and the uuid mint + the insert live INSIDE `execute` so a replay
    // never runs either.
    const idempotencyKey = req.headers.get(IDEMPOTENCY_HEADER);
    const store = createDynamoIdempotencyStore(tableName, "notebook.post");

    let outcome: RunIdempotentResult;
    if (parsed.type === "highlight") {
      const input = parsed.input;
      outcome = await runIdempotent({
        store,
        accountId: user.sub,
        key: idempotencyKey,
        execute: async () => {
          const item: BookUserHighlightItem = {
            userId: user.sub,
            highlightId: crypto.randomUUID(),
            bookId: input.bookId,
            bookTitle: input.bookTitle || input.bookId,
            chapterNumber: input.chapterNumber,
            chapterTitle: input.chapterTitle || `Chapter ${input.chapterNumber}`,
            color: input.color,
            snippet: input.snippet,
            anchor: input.anchor,
            // Overwritten with server time by createHighlight.
            createdAt: "",
            updatedAt: "",
          };

          const created = await createHighlight(tableName, item);
          return { status: 201, body: { entry: highlightItemToNotebookEntry(created) } };
        },
      });
    } else {
      // 201 when a row was stored; 200 with the existing entry for a bookmark
      // on an already-bookmarked chapter or a capture whose captureId is stored.
      outcome = await runNotebookEntryCreate({
        idempotencyStore: store,
        entryStore: createNotebookEntryStore(tableName),
        accountId: user.sub,
        key: idempotencyKey,
        input: parsed,
      });
    }

    if (outcome.kind === "in_progress") {
      return bookErr(
        req,
        409,
        "idempotency_in_progress",
        "A prior identical request is still being processed. Please retry shortly.",
      );
    }
    return bookOk(outcome.body, outcome.status);
  });
}

export async function PATCH(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    const body = await safeJson(req);
    // Addressed by `id`, or by the legacy `highlightId`, whose value may also
    // be a namespaced id.
    const field = body.id !== undefined && body.id !== null ? "id" : "highlightId";
    const id = requireString(body[field], field, { maxLength: 200 });
    const target = classifyNotebookEntryId(id);

    switch (target.kind) {
      case "first_class": {
        if (target.entryType !== "note") {
          throw new BookApiError(
            400,
            "unsupported_update",
            "Only notes and highlights can be edited. Delete and re-create a bookmark or capture instead.",
          );
        }
        const patch = parseNoteUpdateInput(body);
        // Throws 404 not_found when the note does not exist for this account.
        const updated = await updateNotebookNote(tableName, user.sub, target.entryId, patch);
        return bookOk({ entry: notebookEntryItemToNotebookEntry(updated) });
      }
      case "highlight": {
        const patch = parseHighlightUpdateInput(body);
        const updated = await updateHighlight(tableName, user.sub, target.highlightId, patch);
        if (!updated) {
          // updateHighlight throws 404 on a missing row; a null return would only
          // mean the driver echoed no attributes for an existing row — surface as 404.
          throw new BookApiError(404, "not_found", "Highlight not found.");
        }
        return bookOk({ entry: highlightItemToNotebookEntry(updated) });
      }
      default:
        return refuseUnaddressable(target, field);
    }
  });
}

export async function DELETE(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();

    const url = new URL(req.url);
    const id = requireString(
      url.searchParams.get("id") ?? url.searchParams.get("highlightId"),
      "id",
      { maxLength: 200 },
    );
    const target = classifyNotebookEntryId(id);

    switch (target.kind) {
      case "first_class":
        // Throws 404 not_found when the row does not exist for this account; a
        // bookmark's uniqueness marker is removed in the same transaction.
        await deleteNotebookEntry(tableName, user.sub, target.entryType, target.entryId);
        break;
      case "highlight":
        await deleteHighlight(tableName, user.sub, target.highlightId);
        break;
      default:
        return refuseUnaddressable(target, "id");
    }
    return bookOk({ deleted: true });
  });
}
