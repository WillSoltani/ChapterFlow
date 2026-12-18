import "server-only";

import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import {
  bookUserPk,
  REFLECTION_SK_PREFIX,
  reflectionChapterSkPrefix,
  reflectionFeedbackChapterSkPrefix,
  reflectionSk,
} from "./keys";
import { paginateQuery } from "./query-pagination-core";
import { rowToReflectionItem } from "./reflection-core";
import { queryAllItems } from "./repo-shared";
import type { BookUserReflectionItem } from "./types";

/**
 * Persistence for chapter reflections (W1-BE-NOTEBOOK; CL-065, OD-11). One row
 * per (account, bookId, chapterNumber, exampleId) under `bookUserPk(sub)`, so the
 * account-erasure partition sweep removes it. Validation and projection live in
 * reflection-core.ts (pure); this module is the `server-only` DynamoDB seam.
 */

const REFLECTION_ENTITY = "BOOK_USER_REFLECTION";

function toItemOrThrow(row: Record<string, unknown>): BookUserReflectionItem {
  const item = rowToReflectionItem(row);
  if (!item) {
    // Never drop a reader's reflection silently: a malformed row fails the read.
    throw new Error(`Malformed reflection row ${String(row.SK)}.`);
  }
  return item;
}

/**
 * Store the reader's reflection text: latest text wins, `createdAt` is kept
 * from the first submission (`if_not_exists`). One atomic UpdateItem, no
 * read-then-write. Returns the stored item.
 */
export async function upsertReflection(
  tableName: string,
  input: {
    userId: string;
    bookId: string;
    chapterNumber: number;
    exampleId: string;
    text: string;
    now: string;
  },
): Promise<BookUserReflectionItem> {
  const result = await ddbDoc.send(
    new UpdateCommand({
      TableName: tableName,
      Key: {
        PK: bookUserPk(input.userId),
        SK: reflectionSk(input.bookId, input.chapterNumber, input.exampleId),
      },
      // Every attribute is aliased: `text` is a DynamoDB reserved word.
      UpdateExpression:
        "SET #entity = :entity, #userId = :userId, #bookId = :bookId, #chapterNumber = :chapterNumber, " +
        "#exampleId = :exampleId, #text = :text, #updatedAt = :now, #createdAt = if_not_exists(#createdAt, :now)",
      ExpressionAttributeNames: {
        "#entity": "entity",
        "#userId": "userId",
        "#bookId": "bookId",
        "#chapterNumber": "chapterNumber",
        "#exampleId": "exampleId",
        "#text": "text",
        "#updatedAt": "updatedAt",
        "#createdAt": "createdAt",
      },
      ExpressionAttributeValues: {
        ":entity": REFLECTION_ENTITY,
        ":userId": input.userId,
        ":bookId": input.bookId,
        ":chapterNumber": input.chapterNumber,
        ":exampleId": input.exampleId,
        ":text": input.text,
        ":now": input.now,
      },
      ReturnValues: "ALL_NEW",
    }),
  );
  return toItemOrThrow((result.Attributes ?? {}) as Record<string, unknown>);
}

/**
 * The chapter's stored reflections, strongly consistent so a GET after a 2xx
 * POST sees the text, and paginated to completion. A malformed row rejects
 * the read.
 */
export async function listChapterReflectionItems(
  tableName: string,
  userId: string,
  bookId: string,
  chapterNumber: number,
): Promise<BookUserReflectionItem[]> {
  const rows = await queryAllItems({
    TableName: tableName,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": bookUserPk(userId),
      ":prefix": reflectionChapterSkPrefix(bookId, chapterNumber),
    },
    ConsistentRead: true,
  });
  return rows.map(toItemOrThrow);
}

/**
 * The chapter's AI-feedback cache rows (written by the feedback route under
 * `reflectionFeedbackSk`), for the hash join in `buildChapterReflectionsResponse`.
 */
export async function listChapterReflectionFeedbackRows(
  tableName: string,
  userId: string,
  bookId: string,
  chapterNumber: number,
): Promise<Record<string, unknown>[]> {
  return queryAllItems({
    TableName: tableName,
    KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
    ExpressionAttributeValues: {
      ":pk": bookUserPk(userId),
      ":prefix": reflectionFeedbackChapterSkPrefix(bookId, chapterNumber),
    },
    ConsistentRead: true,
  });
}

/**
 * Every stored reflection of the account, for the account export. Unbounded
 * (no page cap), like the other export readers: a right-of-access copy must
 * not silently truncate a heavy user. A malformed row rejects the read, which
 * the export records as `complete: false`.
 */
export async function exportAllReflectionItems(
  tableName: string,
  userId: string,
): Promise<BookUserReflectionItem[]> {
  const rows = await paginateQuery(async (exclusiveStartKey) => {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": bookUserPk(userId),
          ":prefix": REFLECTION_SK_PREFIX,
        },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    return {
      items: res.Items ?? [],
      lastEvaluatedKey: res.LastEvaluatedKey as Record<string, unknown> | undefined,
    };
  }, Number.POSITIVE_INFINITY);
  return rows.map(toItemOrThrow);
}
