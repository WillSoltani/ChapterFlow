// This module was split out of repo.ts (WS3-004). Code moved verbatim.

import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import { BookApiError, transactionCancellationReasons } from "./errors";
import {
  accountStatusSk,
  approvedScenarioPk,
  approvedScenarioSk,
  bookUserPk,
  scenarioLookupPk,
  scenarioLookupSk,
  scenarioModerationPk,
  scenarioModerationSk,
  scenarioSubmissionSk,
} from "./keys";
import type {
  BookApprovedScenarioItem,
  BookScenarioLookupItem,
  BookScenarioModerationItem,
  BookUserScenarioSubmissionItem,
} from "./types";
import {
  readNum,
  readStr,
} from "./repo-shared";

function parseScenarioScope(value: unknown): "work" | "school" | "personal" {
  if (value === "work" || value === "school" || value === "personal") return value;
  return "personal";
}

type TransactItems = NonNullable<TransactWriteCommandInput["TransactItems"]>;

const SCENARIO_WRITE_ATTEMPTS = 3;

/**
 * The gate every write that publishes or queues a scenario carries. Erasing an
 * account marks it deleted before it looks for the reader's scenarios, so a
 * write either lands before that and is found, or is refused here. A check
 * before the write would leave a gap for a request that is already running.
 */
function accountNotDeleted(tableName: string, userId: string): TransactItems[number] {
  return {
    ConditionCheck: {
      TableName: tableName,
      Key: { PK: bookUserPk(userId), SK: accountStatusSk() },
      ConditionExpression: "attribute_not_exists(#status) OR #status <> :deletedStatus",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":deletedStatus": "deleted" },
    },
  };
}

/**
 * Write all items or none. Returns the index of the first refused condition, or
 * null when the write landed. A conflict with a concurrent write has written
 * nothing and is tried again.
 */
async function writeTogether(items: TransactItems): Promise<number | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ddbDoc.send(new TransactWriteCommand({ TransactItems: items }));
      return null;
    } catch (error: unknown) {
      const reasons = transactionCancellationReasons(error);
      const refused = reasons?.findIndex((r) => r.Code === "ConditionalCheckFailed") ?? -1;
      if (refused >= 0) return refused;
      if (reasons === null || attempt === SCENARIO_WRITE_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

function submissionRow(item: BookUserScenarioSubmissionItem) {
  return {
    PK: bookUserPk(item.userId),
    SK: scenarioSubmissionSk(item.bookId, item.chapterNumber, item.submissionId),
    entity: "BOOK_USER_SCENARIO_SUBMISSION",
    ...item,
  };
}

function lookupRow(item: BookScenarioLookupItem) {
  return {
    PK: scenarioLookupPk(item.submissionId),
    SK: scenarioLookupSk(),
    entity: "BOOK_SCENARIO_LOOKUP",
    ...item,
  };
}

function approvedRow(item: BookApprovedScenarioItem) {
  return {
    PK: approvedScenarioPk(item.bookId, item.chapterNumber),
    SK: approvedScenarioSk(item.approvedAt, item.submissionId),
    entity: "BOOK_SCENARIO_APPROVED",
    ...item,
  };
}

/**
 * Store a new submission with its lookup row and, by outcome, its published copy
 * or its place in the review queue. Refused for a deleted account.
 */
export async function saveNewScenario(
  tableName: string,
  rows: {
    submission: BookUserScenarioSubmissionItem;
    lookup: BookScenarioLookupItem;
    approved?: BookApprovedScenarioItem;
    moderation?: BookScenarioModerationItem;
  }
): Promise<void> {
  const items: TransactItems = [
    accountNotDeleted(tableName, rows.submission.userId),
    { Put: { TableName: tableName, Item: submissionRow(rows.submission) } },
    { Put: { TableName: tableName, Item: lookupRow(rows.lookup) } },
  ];
  if (rows.approved) items.push({ Put: { TableName: tableName, Item: approvedRow(rows.approved) } });
  if (rows.moderation) {
    items.push({
      Put: {
        TableName: tableName,
        Item: {
          PK: scenarioModerationPk("PENDING"),
          SK: scenarioModerationSk(rows.moderation.queuedAt, rows.moderation.submissionId),
          entity: "BOOK_SCENARIO_MODERATION_QUEUE",
          ...rows.moderation,
        },
      },
    });
  }
  if ((await writeTogether(items)) !== null) {
    throw new BookApiError(
      403,
      "account_deleted",
      "This account has been deleted and is no longer accessible."
    );
  }
}

/**
 * Store an admin's decision on a submission: the submission and its lookup row,
 * the published copy added or removed, and the review-queue row removed.
 *
 * Both rows must still exist, so a decision can never bring back a submission
 * that was erased meanwhile ("not_found"). Publishing also needs an account that
 * is not deleted ("account_deleted"); a rejection does not, so a published
 * scenario can always be taken down.
 */
export async function saveScenarioReview(
  tableName: string,
  rows: {
    submission: BookUserScenarioSubmissionItem;
    lookup: BookScenarioLookupItem;
    /** The queue position of a submission that was waiting for review. */
    queuedAt?: string | undefined;
    publish?: BookApprovedScenarioItem | undefined;
    /** `approvedAt` of the published copy to take down. */
    unpublishApprovedAt?: string | undefined;
  }
): Promise<"saved" | "not_found" | "account_deleted"> {
  const { submission, lookup } = rows;
  const items: TransactItems = [
    {
      Put: {
        TableName: tableName,
        Item: submissionRow(submission),
        ConditionExpression: "attribute_exists(PK)",
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: lookupRow(lookup),
        ConditionExpression: "attribute_exists(PK)",
      },
    },
  ];
  if (rows.publish) {
    items.push(accountNotDeleted(tableName, submission.userId), {
      Put: { TableName: tableName, Item: approvedRow(rows.publish) },
    });
  }
  if (rows.unpublishApprovedAt) {
    items.push({
      Delete: {
        TableName: tableName,
        Key: {
          PK: approvedScenarioPk(submission.bookId, submission.chapterNumber),
          SK: approvedScenarioSk(rows.unpublishApprovedAt, submission.submissionId),
        },
      },
    });
  }
  if (rows.queuedAt) {
    items.push({
      Delete: {
        TableName: tableName,
        Key: {
          PK: scenarioModerationPk("PENDING"),
          SK: scenarioModerationSk(rows.queuedAt, submission.submissionId),
        },
      },
    });
  }
  const refused = await writeTogether(items);
  if (refused === null) return "saved";
  return refused < 2 ? "not_found" : "account_deleted";
}

export async function getUserScenarioSubmission(
  tableName: string,
  userId: string,
  bookId: string,
  chapterNumber: number,
  submissionId: string
): Promise<BookUserScenarioSubmissionItem | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: bookUserPk(userId),
        SK: scenarioSubmissionSk(bookId, chapterNumber, submissionId),
      },
    })
  );
  const item = res.Item;
  if (!item) return null;
  return {
    userId,
    submissionId,
    bookId,
    chapterNumber,
    chapterId: readStr(item.chapterId),
    title: readStr(item.title) || "",
    scenario: readStr(item.scenario) || "",
    whatToDo: readStr(item.whatToDo) || "",
    whyItMatters: readStr(item.whyItMatters) || "",
    scope: parseScenarioScope(item.scope),
    status:
      item.status === "approved"
        ? "approved"
        : item.status === "rejected"
          ? "rejected"
          : "pending",
    pointsAwarded: Math.max(0, readNum(item.pointsAwarded) ?? 0),
    createdAt: readStr(item.createdAt) || "",
    updatedAt: readStr(item.updatedAt) || "",
    reviewedAt: readStr(item.reviewedAt),
    reviewedBy: readStr(item.reviewedBy),
    reviewNotes: readStr(item.reviewNotes),
  };
}

export async function listUserScenarioSubmissions(
  tableName: string,
  userId: string,
  opts?: { bookId?: string; chapterNumber?: number; limit?: number }
): Promise<BookUserScenarioSubmissionItem[]> {
  const prefix =
    opts?.bookId && typeof opts.chapterNumber === "number"
      ? `SCENARIO#${opts.bookId}#${String(Math.max(0, Math.floor(opts.chapterNumber))).padStart(4, "0")}#`
      : opts?.bookId
        ? `SCENARIO#${opts.bookId}#`
        : "SCENARIO#";
  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": bookUserPk(userId),
        ":prefix": prefix,
      },
      ScanIndexForward: false,
      ...(opts?.limit
        ? { Limit: Math.max(1, Math.min(200, Math.floor(opts.limit))) }
        : {}),
    })
  );
  const items: Array<BookUserScenarioSubmissionItem | null> = (res.Items ?? []).map((item) => {
    const bookId = readStr(item.bookId);
    const chapterNumber = readNum(item.chapterNumber);
    const submissionId = readStr(item.submissionId);
    if (!bookId || !chapterNumber || !submissionId) return null;
    return {
      userId,
      submissionId,
      bookId,
      chapterNumber,
      chapterId: readStr(item.chapterId),
      title: readStr(item.title) || "",
      scenario: readStr(item.scenario) || "",
      whatToDo: readStr(item.whatToDo) || "",
      whyItMatters: readStr(item.whyItMatters) || "",
      scope: parseScenarioScope(item.scope),
      status:
        item.status === "approved"
          ? "approved"
          : item.status === "rejected"
            ? "rejected"
            : "pending",
      pointsAwarded: Math.max(0, readNum(item.pointsAwarded) ?? 0),
      createdAt: readStr(item.createdAt) || "",
      updatedAt: readStr(item.updatedAt) || "",
      reviewedAt: readStr(item.reviewedAt),
      reviewedBy: readStr(item.reviewedBy),
      reviewNotes: readStr(item.reviewNotes),
    } satisfies BookUserScenarioSubmissionItem;
  });
  return items.filter((item): item is BookUserScenarioSubmissionItem => item !== null);
}

export async function getScenarioLookup(
  tableName: string,
  submissionId: string
): Promise<BookScenarioLookupItem | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: scenarioLookupPk(submissionId),
        SK: scenarioLookupSk(),
      },
    })
  );
  const item = res.Item;
  if (!item) return null;
  const userId = readStr(item.userId);
  const bookId = readStr(item.bookId);
  const chapterNumber = readNum(item.chapterNumber);
  if (!userId || !bookId || !chapterNumber) return null;
  return {
    submissionId,
    userId,
    bookId,
    chapterNumber,
    createdAt: readStr(item.createdAt) || "",
    status:
      item.status === "approved"
        ? "approved"
        : item.status === "rejected"
          ? "rejected"
          : "pending",
    pointsAwarded: Math.max(0, readNum(item.pointsAwarded) ?? 0),
    queuedAt: readStr(item.queuedAt),
    approvedAt: readStr(item.approvedAt),
    updatedAt: readStr(item.updatedAt) || "",
  };
}

export async function listPendingScenarioModerationItems(
  tableName: string,
  limit = 200
): Promise<BookScenarioModerationItem[]> {
  const capped = Math.max(1, Math.min(500, Math.floor(limit)));
  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: {
        ":pk": scenarioModerationPk("PENDING"),
      },
      ScanIndexForward: true,
      Limit: capped,
    })
  );
  const items: Array<BookScenarioModerationItem | null> = (res.Items ?? []).map((item) => {
    const userId = readStr(item.userId);
    const submissionId = readStr(item.submissionId);
    const bookId = readStr(item.bookId);
    const chapterNumber = readNum(item.chapterNumber);
    const queuedAt = readStr(item.queuedAt);
    if (!userId || !submissionId || !bookId || !chapterNumber || !queuedAt) return null;
    return {
      userId,
      submissionId,
      bookId,
      chapterNumber,
      chapterId: readStr(item.chapterId),
      title: readStr(item.title) || "",
      scenario: readStr(item.scenario) || "",
      whatToDo: readStr(item.whatToDo) || "",
      whyItMatters: readStr(item.whyItMatters) || "",
      scope: parseScenarioScope(item.scope),
      status: "pending",
      pointsAwarded: Math.max(0, readNum(item.pointsAwarded) ?? 0),
      createdAt: readStr(item.createdAt) || "",
      updatedAt: readStr(item.updatedAt) || "",
      reviewedAt: readStr(item.reviewedAt),
      reviewedBy: readStr(item.reviewedBy),
      reviewNotes: readStr(item.reviewNotes),
      queuedAt,
    } satisfies BookScenarioModerationItem;
  });
  return items.filter((item): item is BookScenarioModerationItem => item !== null);
}

export async function listApprovedScenariosForChapter(
  tableName: string,
  bookId: string,
  chapterNumber: number,
  limit = 200
): Promise<BookApprovedScenarioItem[]> {
  const capped = Math.max(1, Math.min(500, Math.floor(limit)));
  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: {
        ":pk": approvedScenarioPk(bookId, chapterNumber),
      },
      ScanIndexForward: true,
      Limit: capped,
    })
  );
  const items: Array<BookApprovedScenarioItem | null> = (res.Items ?? []).map((item) => {
    const submissionId = readStr(item.submissionId);
    const userId = readStr(item.userId);
    if (!submissionId || !userId) return null;
    return {
      submissionId,
      userId,
      bookId,
      chapterNumber,
      chapterId: readStr(item.chapterId),
      title: readStr(item.title) || "",
      scenario: readStr(item.scenario) || "",
      whatToDo: readStr(item.whatToDo) || "",
      whyItMatters: readStr(item.whyItMatters) || "",
      scope: parseScenarioScope(item.scope),
      approvedAt: readStr(item.approvedAt) || "",
      createdAt: readStr(item.createdAt) || "",
      updatedAt: readStr(item.updatedAt) || "",
    } satisfies BookApprovedScenarioItem;
  });
  return items.filter((item): item is BookApprovedScenarioItem => item !== null);
}

/**
 * Atomically reserve one scenario submission against a user's daily cap
 * (L41), BEFORE the Haiku moderation call runs. Moved verbatim from
 * me/books/[bookId]/chapters/[chapterNumber]/scenarios/route.ts (WS3-002).
 * Returns true when reserved, false when the daily cap is already reached.
 */
export async function reserveScenarioSubmitSlot(
  tableName: string,
  userId: string,
  submitDay: string,
  limit: number,
  now: string,
  ttlEpochSeconds: number
): Promise<boolean> {
  try {
    await ddbDoc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: bookUserPk(userId), SK: `SCENARIO_SUBMIT_LIMIT#${submitDay}` },
        UpdateExpression:
          "SET #count = if_not_exists(#count, :zero) + :one, updatedAt = :now, entity = :entity, #ttl = :ttl",
        ConditionExpression: "attribute_not_exists(#count) OR #count < :limit",
        ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":zero": 0,
          ":one": 1,
          ":now": now,
          ":entity": "SCENARIO_SUBMIT_LIMIT",
          ":ttl": ttlEpochSeconds,
          ":limit": limit,
        },
      }),
    );
    return true;
  } catch (e) {
    if (e instanceof ConditionalCheckFailedException) {
      return false;
    }
    throw e;
  }
}
