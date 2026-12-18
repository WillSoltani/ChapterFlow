import "server-only";

import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";

import { ddbDoc } from "@/app/app/api/_lib/aws";
import { BookApiError } from "./errors";
import {
  RETENTION_DAYS_MODERATION_REPORT,
  moderationReportLookupPk,
  moderationReportLookupSk,
  moderationReportQueuePk,
  moderationReportQueueSk,
  nowIso,
  ttlEpochSeconds,
  type ModerationReportStatus,
} from "./keys";
import type { BookModerationReportItem } from "./types";
import type { ModerationReportInput } from "./safety-core";

/**
 * moderation-repo.ts — the queue that puts a report in front of a human
 * (WP-BE-MODERATION-01).
 *
 * STORAGE, and why it is shaped this way:
 *
 *  - The report lives OUTSIDE the reporter's partition, in a per-status queue
 *    partition. A report is evidence held for the safety of the person reported
 *    ON; if it lived in the reporter's partition, `eraseUserData`'s partition
 *    sweep would delete it and a reporter could erase the evidence against
 *    someone by deleting their own account. Retention is therefore the report's
 *    own 365-day TTL, NOT the reporter's account lifetime
 *    (docs/DATA-RETENTION.md; owner-delegated default, reversible).
 *  - The QUEUE row is canonical — it carries the whole report — so listing a
 *    status is one Query with no per-item follow-up read.
 *  - A tiny LOOKUP row maps reportId → (status, createdAt), because a status
 *    change moves the queue row between partitions and `PATCH {reportId}` knows
 *    only the id. Queue-move and lookup-rewrite happen in ONE TransactWrite, so
 *    the locator can never point at a row that isn't there.
 */

const REPORT_ENTITY = "BOOK_MODERATION_REPORT";
const LOOKUP_ENTITY = "BOOK_MODERATION_REPORT_LOOKUP";

/** Max reports returned by one admin list page. */
export const MODERATION_REPORT_PAGE_SIZE_MAX = 100;
export const MODERATION_REPORT_PAGE_SIZE_DEFAULT = 25;

type LookupRow = {
  reportId: string;
  status: ModerationReportStatus;
  createdAt: string;
};

/**
 * The report's TTL, anchored to the ORIGINAL filing time (`createdAt`), never
 * to "now". `queueRow`/`lookupRow` are re-run on every status transition
 * (`setModerationReportStatus` rewrites both rows even for a same-status
 * overwrite), so a `reportTtl()` that read `Date.now()` at call time would
 * re-stamp a fresh 365-day window every time an admin touched the report — a
 * report actioned on day 300 would then live to day 665, silently breaking the
 * "365 days" docs/DATA-RETENTION.md promises. `report.createdAt` never changes
 * across a transition (`setModerationReportStatus` copies it verbatim onto
 * `updated`), so this is a pure function of a fixed input and always
 * recomputes to the exact SAME epoch second a status move must preserve.
 */
function reportTtl(createdAt: string): number {
  return ttlEpochSeconds(RETENTION_DAYS_MODERATION_REPORT, Date.parse(createdAt));
}

function toReportItem(item: Record<string, unknown>): BookModerationReportItem {
  const asStringOrNull = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  return {
    reportId: String(item.reportId ?? ""),
    reporterUserId: String(item.reporterUserId ?? ""),
    targetUserId: asStringOrNull(item.targetUserId),
    contentId: asStringOrNull(item.contentId),
    contentType: asStringOrNull(item.contentType),
    reason: String(item.reason ?? ""),
    details: asStringOrNull(item.details),
    status: (item.status as ModerationReportStatus) ?? "received",
    createdAt: String(item.createdAt ?? ""),
    updatedAt: String(item.updatedAt ?? item.createdAt ?? ""),
    reviewedBy: asStringOrNull(item.reviewedBy),
    reviewedAt: asStringOrNull(item.reviewedAt),
    reviewNote: asStringOrNull(item.reviewNote),
  };
}

function queueRow(report: BookModerationReportItem): Record<string, unknown> {
  return {
    PK: moderationReportQueuePk(report.status),
    SK: moderationReportQueueSk(report.createdAt, report.reportId),
    entity: REPORT_ENTITY,
    ...report,
    ttl: reportTtl(report.createdAt),
  };
}

function lookupRow(report: BookModerationReportItem): Record<string, unknown> {
  return {
    PK: moderationReportLookupPk(report.reportId),
    SK: moderationReportLookupSk(),
    entity: LOOKUP_ENTITY,
    reportId: report.reportId,
    status: report.status,
    createdAt: report.createdAt,
    // Same period as the queue row it points at, so the locator never outlives
    // its target (pinned by keys.retention.test.ts), anchored to the SAME
    // createdAt so it never outlives the filing date either.
    ttl: reportTtl(report.createdAt),
  };
}

/**
 * File a new report at status `received`. The queue row and its locator are
 * written in one transaction, so a report is never listable-but-unpatchable (or
 * the reverse). The route wraps this in `runIdempotent`, so a retried POST with
 * the same `Idempotency-Key` replays the first outcome and never reaches here a
 * second time.
 */
export async function createModerationReport(
  tableName: string,
  input: ModerationReportInput & { reporterUserId: string },
): Promise<BookModerationReportItem> {
  const now = nowIso();
  const report: BookModerationReportItem = {
    reportId: crypto.randomUUID(),
    reporterUserId: input.reporterUserId,
    targetUserId: input.targetUserId,
    contentId: input.contentId,
    contentType: input.contentType,
    reason: input.reason,
    details: input.details,
    status: "received",
    createdAt: now,
    updatedAt: now,
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
  };

  await ddbDoc.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: tableName,
            Item: queueRow(report),
            ConditionExpression: "attribute_not_exists(SK)",
          },
        },
        {
          Put: {
            TableName: tableName,
            Item: lookupRow(report),
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ],
    }),
  );

  return report;
}

export type ModerationReportPage = {
  reports: BookModerationReportItem[];
  /** Opaque cursor for the next page; null when the queue is exhausted. */
  nextCursor: string | null;
};

/**
 * One page of the queue for `status`, newest first. The cursor is the
 * base64url-encoded DynamoDB `LastEvaluatedKey`, so paging resumes exactly
 * after the last row this call returned (never a client-side slice).
 */
export async function listModerationReports(
  tableName: string,
  status: ModerationReportStatus,
  opts: { limit: number; cursor?: string | null },
): Promise<ModerationReportPage> {
  let exclusiveStartKey: Record<string, unknown> | undefined;
  if (opts.cursor) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8"));
    } catch {
      throw new BookApiError(400, "invalid_cursor", "cursor is not a valid pagination cursor.");
    }
    // JSON.parse happily yields a number, string or array from a well-formed but
    // wrong cursor; those would reach DynamoDB as a malformed ExclusiveStartKey
    // and surface as a 500. Reject them here as the 400 they are.
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new BookApiError(400, "invalid_cursor", "cursor is not a valid pagination cursor.");
    }
    exclusiveStartKey = decoded as Record<string, unknown>;
  }

  const res = await ddbDoc.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": moderationReportQueuePk(status) },
      ScanIndexForward: false,
      Limit: opts.limit,
      ExclusiveStartKey: exclusiveStartKey,
    }),
  );

  const lastKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  return {
    reports: (res.Items ?? []).map(toReportItem),
    nextCursor: lastKey
      ? Buffer.from(JSON.stringify(lastKey), "utf8").toString("base64url")
      : null,
  };
}

async function readLookup(
  tableName: string,
  reportId: string,
): Promise<LookupRow | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: moderationReportLookupPk(reportId), SK: moderationReportLookupSk() },
    }),
  );
  if (!res.Item) return null;
  return {
    reportId: String(res.Item.reportId ?? reportId),
    status: (res.Item.status as ModerationReportStatus) ?? "received",
    createdAt: String(res.Item.createdAt ?? ""),
  };
}

/** Read one report by id, following the locator to its current queue partition. */
export async function getModerationReport(
  tableName: string,
  reportId: string,
): Promise<BookModerationReportItem | null> {
  const lookup = await readLookup(tableName, reportId);
  if (!lookup) return null;
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: moderationReportQueuePk(lookup.status),
        SK: moderationReportQueueSk(lookup.createdAt, lookup.reportId),
      },
    }),
  );
  return res.Item ? toReportItem(res.Item) : null;
}

/**
 * Send a report-status TransactWrite and map a cancelled/conditional-check
 * failure to the same `409 report_conflict` regardless of which branch of
 * {@link setModerationReportStatus} built it. Shared so the same-status
 * overwrite (single conditional Put) and the cross-queue move (delete + two
 * puts) can never drift into different error behavior — before this helper
 * existed, the same-status Put ran OUTSIDE the try/catch entirely, so a race
 * on it surfaced as an unmapped 500 instead of the documented 409.
 */
async function sendReportTransaction(
  transactItems: NonNullable<TransactWriteCommandInput["TransactItems"]>,
): Promise<void> {
  try {
    await ddbDoc.send(new TransactWriteCommand({ TransactItems: transactItems }));
  } catch (error) {
    const name =
      error && typeof error === "object" && "name" in error
        ? (error as { name: string }).name
        : "";
    if (name === "TransactionCanceledException" || name === "ConditionalCheckFailedException") {
      throw new BookApiError(
        409,
        "report_conflict",
        "This report was updated by someone else. Reload and try again.",
      );
    }
    throw error;
  }
}

/**
 * Move a report to a new status.
 *
 * Delete-old-queue-row + put-new-queue-row + rewrite-locator commit as ONE
 * TransactWrite, conditioned on the old row still being where the locator says
 * it is. Two admins racing on the same report therefore produce one winner and
 * one `report_conflict`, never a duplicated report in two queues or a locator
 * pointing at a deleted row. A no-op transition (same status) short-circuits
 * to a single conditional Put, mapped through the SAME `report_conflict`
 * handling as the move.
 */
export async function setModerationReportStatus(
  tableName: string,
  reportId: string,
  nextStatus: ModerationReportStatus,
  reviewedBy: string,
  reviewNote: string | null,
): Promise<BookModerationReportItem> {
  const current = await getModerationReport(tableName, reportId);
  if (!current) {
    throw new BookApiError(404, "report_not_found", "No moderation report with that id.");
  }

  const now = nowIso();
  const updated: BookModerationReportItem = {
    ...current,
    status: nextStatus,
    updatedAt: now,
    reviewedBy,
    reviewedAt: now,
    reviewNote,
  };

  if (current.status === nextStatus) {
    // Same partition: overwrite in place (no move, so no delete/put pair). Now
    // routed through the SAME sendReportTransaction mapping as the move below,
    // so a race on this Put also surfaces as 409 report_conflict, not a raw
    // TransactionCanceledException / 500.
    await sendReportTransaction([
      {
        Put: {
          TableName: tableName,
          Item: queueRow(updated),
          ConditionExpression: "attribute_exists(SK)",
        },
      },
    ]);
    return updated;
  }

  await sendReportTransaction([
    {
      Delete: {
        TableName: tableName,
        Key: {
          PK: moderationReportQueuePk(current.status),
          SK: moderationReportQueueSk(current.createdAt, current.reportId),
        },
        // Only the admin who saw the report in THIS queue may move it.
        ConditionExpression: "attribute_exists(SK)",
      },
    },
    { Put: { TableName: tableName, Item: queueRow(updated) } },
    { Put: { TableName: tableName, Item: lookupRow(updated) } },
  ]);

  return updated;
}
