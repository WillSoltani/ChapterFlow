import "server-only";

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import { BookApiError, isTransactionConditionFailedAt } from "./errors";
import {
  bookUserPk,
  HIGHLIGHT_SK_PREFIX,
  NOTEBOOK_ENTRY_SK_PREFIX,
  notebookBookmarkUniqueSk,
  notebookCaptureSk,
  notebookEntrySk,
  nowIso,
} from "./keys";
import {
  applyNoteUpdate,
  notebookEntryItemToNotebookEntry,
  rowToNotebookEntryItem,
  type NotebookEntryCreateStore,
  type ParsedNoteUpdate,
} from "./notebook-entries-core";
import { highlightItemToNotebookEntry } from "./notebook-highlights-core";
import { paginateQuery } from "./query-pagination-core";
import { isConditionalCheckFailed, queryAllItems } from "./repo-shared";
import type {
  BookUserHighlightItem,
  BookUserNotebookEntryItem,
  NotebookEntry,
  NotebookFirstClassEntryType,
} from "./types";

/**
 * Persistence for first-class notebook entries: notes, bookmarks and captures
 * (W1-BE-NOTEBOOK; CL-047, CL-100). Rows live under the user partition keyed
 * `NOTEBOOK_ENTRY#<type>#<id>`, so one begins_with Query lists them and the
 * account-erasure partition sweep deletes them. Validation, projection and the
 * create orchestration live in notebook-entries-core.ts (pure); this module is
 * the `server-only` DynamoDB seam, mirroring notebook-highlight-repo.ts.
 *
 * Uniqueness is enforced by DynamoDB conditions, never by a read-then-write:
 * - bookmark: a marker row `notebookBookmarkUniqueSk(bookId, chapterNumber)` is
 *   put in the SAME transaction as the entry, both `attribute_not_exists(SK)`;
 *   a second create loses the condition and returns the marker's entry.
 * - capture: the row's SK is keyed by the extension-minted captureId, so a
 *   conditional put makes the first write win.
 */

const ENTRY_ENTITY = "BOOK_USER_NOTEBOOK_ENTRY";
const BOOKMARK_KEY_ENTITY = "BOOK_USER_NOTEBOOK_BOOKMARK_KEY";
/** Bounded retries for the rare races (a marker deleted mid-create, a concurrent note edit). */
const MAX_ATTEMPTS = 3;

function entryRow(item: BookUserNotebookEntryItem): Record<string, unknown> {
  return {
    PK: bookUserPk(item.userId),
    SK: notebookEntrySk(item.entryType, item.entryId),
    entity: ENTRY_ENTITY,
    ...item,
  };
}

function toItemOrThrow(row: Record<string, unknown>): BookUserNotebookEntryItem {
  const item = rowToNotebookEntryItem(row);
  if (!item) {
    // Never drop a user's entry silently: a malformed row fails the read.
    throw new Error(`Malformed notebook entry row ${String(row.SK)}.`);
  }
  return item;
}

export async function getNotebookEntryItem(
  tableName: string,
  userId: string,
  entryType: NotebookFirstClassEntryType,
  entryId: string,
): Promise<BookUserNotebookEntryItem | null> {
  const result = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: bookUserPk(userId), SK: notebookEntrySk(entryType, entryId) },
      ConsistentRead: true,
    }),
  );
  return result.Item ? toItemOrThrow(result.Item) : null;
}

/**
 * Every first-class entry of the account, paginated to completion (a single
 * Query page stops at 1MB). A malformed row rejects the whole read.
 */
export async function listNotebookEntryItems(
  tableName: string,
  userId: string,
): Promise<BookUserNotebookEntryItem[]> {
  const rows = await queryAllItems({
    TableName: tableName,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": bookUserPk(userId),
      ":prefix": NOTEBOOK_ENTRY_SK_PREFIX,
    },
  });
  return rows.map(toItemOrThrow);
}

async function insertNote(
  tableName: string,
  item: BookUserNotebookEntryItem,
): Promise<BookUserNotebookEntryItem> {
  await ddbDoc.send(
    new PutCommand({
      TableName: tableName,
      Item: entryRow(item),
      ConditionExpression: "attribute_not_exists(SK)",
    }),
  );
  return item;
}

async function readBookmarkMarkerEntryId(
  tableName: string,
  userId: string,
  bookId: string,
  chapterNumber: number,
): Promise<string | null> {
  const result = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: bookUserPk(userId), SK: notebookBookmarkUniqueSk(bookId, chapterNumber) },
      ConsistentRead: true,
    }),
  );
  const entryId = result.Item?.entryId;
  return typeof entryId === "string" ? entryId : null;
}

async function insertBookmark(
  tableName: string,
  item: BookUserNotebookEntryItem,
): Promise<{ created: boolean; item: BookUserNotebookEntryItem }> {
  const { bookId, chapterNumber } = item;
  if (bookId === null || chapterNumber === null) {
    throw new Error("A bookmark row requires bookId and chapterNumber.");
  }
  const pk = bookUserPk(item.userId);
  const markerSk = notebookBookmarkUniqueSk(bookId, chapterNumber);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      await ddbDoc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: tableName,
                Item: {
                  PK: pk,
                  SK: markerSk,
                  entity: BOOKMARK_KEY_ENTITY,
                  userId: item.userId,
                  entryId: item.entryId,
                  bookId,
                  chapterNumber,
                  createdAt: item.createdAt,
                },
                ConditionExpression: "attribute_not_exists(SK)",
              },
            },
            {
              Put: {
                TableName: tableName,
                Item: entryRow(item),
                ConditionExpression: "attribute_not_exists(SK)",
              },
            },
          ],
        }),
      );
      return { created: true, item };
    } catch (err) {
      if (!isTransactionConditionFailedAt(err, 0)) throw err;
    }

    // A bookmark already holds (bookId, chapterNumber): return it unchanged.
    const existingId = await readBookmarkMarkerEntryId(tableName, item.userId, bookId, chapterNumber);
    if (existingId) {
      const existing = await getNotebookEntryItem(tableName, item.userId, "bookmark", existingId);
      if (existing) return { created: false, item: existing };
      throw new Error(`Bookmark marker ${markerSk} points at a missing entry ${existingId}.`);
    }
    // The marker vanished between the failed put and the read (a concurrent
    // delete): try the create again.
  }
  throw new Error(`Bookmark create for ${markerSk} kept racing a concurrent delete.`);
}

async function insertCapture(
  tableName: string,
  item: BookUserNotebookEntryItem,
): Promise<{ created: boolean; item: BookUserNotebookEntryItem }> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      await ddbDoc.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            ...entryRow(item),
            SK: notebookCaptureSk(item.entryId),
          },
          ConditionExpression: "attribute_not_exists(SK)",
        }),
      );
      return { created: true, item };
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
    // First write wins: return the stored capture unchanged.
    const existing = await getNotebookEntryItem(tableName, item.userId, "capture", item.entryId);
    if (existing) return { created: false, item: existing };
  }
  throw new Error(`Capture create for ${item.entryId} kept racing a concurrent delete.`);
}

/** The DynamoDB {@link NotebookEntryCreateStore} the POST route hands the create orchestrator. */
export function createNotebookEntryStore(tableName: string): NotebookEntryCreateStore {
  return {
    insertNote: (item) => insertNote(tableName, item),
    insertBookmark: (item) => insertBookmark(tableName, item),
    insertCapture: (item) => insertCapture(tableName, item),
  };
}

/**
 * Apply a validated patch to a first-class note and return the stored
 * post-update item. 404 `not_found` when the note does not exist (a missing row
 * or another user's id: wrong partition). The write is conditioned on the
 * `updatedAt` it read, so a concurrent edit is retried on fresh state instead of
 * being overwritten; `updatedAt` always moves strictly later.
 */
export async function updateNotebookNote(
  tableName: string,
  userId: string,
  entryId: string,
  patch: ParsedNoteUpdate,
): Promise<BookUserNotebookEntryItem> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const current = await getNotebookEntryItem(tableName, userId, "note", entryId);
    if (!current) throw new BookApiError(404, "not_found", "Notebook entry not found.");
    const next = applyNoteUpdate(current, patch, nowIso());
    try {
      await ddbDoc.send(
        new PutCommand({
          TableName: tableName,
          Item: entryRow(next),
          ConditionExpression: "attribute_exists(SK) AND updatedAt = :prev",
          ExpressionAttributeValues: { ":prev": current.updatedAt },
        }),
      );
      return next;
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
    }
  }
  throw new Error(`Note ${entryId} update kept conflicting with concurrent edits.`);
}

/**
 * Delete a first-class entry. 404 `not_found` when it does not exist. A
 * bookmark's uniqueness marker is removed in the same transaction, so the
 * chapter can be bookmarked again.
 */
export async function deleteNotebookEntry(
  tableName: string,
  userId: string,
  entryType: NotebookFirstClassEntryType,
  entryId: string,
): Promise<void> {
  const key = { PK: bookUserPk(userId), SK: notebookEntrySk(entryType, entryId) };

  if (entryType !== "bookmark") {
    try {
      await ddbDoc.send(
        new DeleteCommand({
          TableName: tableName,
          Key: key,
          ConditionExpression: "attribute_exists(SK)",
        }),
      );
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        throw new BookApiError(404, "not_found", "Notebook entry not found.");
      }
      throw err;
    }
    return;
  }

  const existing = await getNotebookEntryItem(tableName, userId, "bookmark", entryId);
  if (!existing || existing.bookId === null || existing.chapterNumber === null) {
    if (!existing) throw new BookApiError(404, "not_found", "Notebook entry not found.");
    throw new Error(`Bookmark ${entryId} has no (bookId, chapterNumber).`);
  }
  try {
    await ddbDoc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: tableName,
              Key: key,
              ConditionExpression: "attribute_exists(SK)",
            },
          },
          {
            Delete: {
              TableName: tableName,
              Key: {
                PK: key.PK,
                SK: notebookBookmarkUniqueSk(existing.bookId, existing.chapterNumber),
              },
              // Only this bookmark's own marker is removed.
              ConditionExpression: "attribute_not_exists(SK) OR entryId = :entryId",
              ExpressionAttributeValues: { ":entryId": entryId },
            },
          },
        ],
      }),
    );
  } catch (err) {
    if (isTransactionConditionFailedAt(err, 0)) {
      throw new BookApiError(404, "not_found", "Notebook entry not found.");
    }
    throw err;
  }
}

/** Every row under (user partition, SK prefix), following pages with no cap. */
async function queryAllUserRowsUncapped(
  tableName: string,
  userId: string,
  skPrefix: string,
): Promise<Record<string, unknown>[]> {
  return paginateQuery(async (exclusiveStartKey) => {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: { ":pk": bookUserPk(userId), ":prefix": skPrefix },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    return {
      items: res.Items ?? [],
      lastEvaluatedKey: res.LastEvaluatedKey as Record<string, unknown> | undefined,
    };
  }, Number.POSITIVE_INFINITY);
}

function highlightRowOrThrow(row: Record<string, unknown>): BookUserHighlightItem {
  if (
    typeof row.highlightId !== "string" ||
    !row.highlightId ||
    typeof row.bookId !== "string" ||
    typeof row.chapterNumber !== "number"
  ) {
    throw new Error(`Malformed highlight row ${String(row.SK)}.`);
  }
  return row as BookUserHighlightItem;
}

/**
 * The account export's `notebookEntries` source (Invariant 15): every highlight
 * plus every first-class note, bookmark and capture, projected exactly as the
 * notebook GET projects them, oldest first. Unbounded (no page cap), like the
 * other export readers, because a right-of-access copy must not silently
 * truncate. A malformed row rejects the read, which the export records as
 * `complete: false`.
 */
export async function exportAllNotebookEntries(
  tableName: string,
  userId: string,
): Promise<NotebookEntry[]> {
  const [highlightRows, entryRows] = await Promise.all([
    queryAllUserRowsUncapped(tableName, userId, HIGHLIGHT_SK_PREFIX),
    queryAllUserRowsUncapped(tableName, userId, NOTEBOOK_ENTRY_SK_PREFIX),
  ]);
  const entries = [
    ...highlightRows.map((row) => highlightItemToNotebookEntry(highlightRowOrThrow(row))),
    ...entryRows.map((row) => notebookEntryItemToNotebookEntry(toItemOrThrow(row))),
  ];
  return entries.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}
