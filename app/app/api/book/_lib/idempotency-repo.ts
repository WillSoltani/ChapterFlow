import "server-only";

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

import { ddbDoc } from "@/app/app/api/_lib/aws";
import { bookUserPk } from "./keys";
import {
  IDEMPOTENCY_STALE_RESERVATION_MS,
  type IdempotencyStore,
  type ReserveResult,
  type StoredIdempotentOutcome,
} from "./idempotency-core";

// Durable, account-scoped DynamoDB implementation of the idempotency store
// (WP-IDEMPOTENCY-01). Records live under the requesting user's partition
// (`bookUserPk`) so a key can only ever replay that same account's outcome, and
// expire via the table's `ttl` attribute so the dedupe ledger self-cleans.

const ENTITY = "BOOK_IDEMPOTENCY";

// A completed record replays for this long. DynamoDB TTL deletes lazily, so
// this is not what frees a crashed reservation: an `in_progress` record older
// than IDEMPOTENCY_STALE_RESERVATION_MS is taken over by the next retry
// (single winner, conditional write) — see `reserve`.
const RECORD_TTL_SECONDS = 24 * 60 * 60;

function idempotencySk(routeKey: string, key: string): string {
  return `IDEMPOTENCY#${routeKey}#${key}`;
}

function isConditionalCheckFailed(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  return (
    rec.name === "ConditionalCheckFailedException" ||
    rec.__type === "ConditionalCheckFailedException"
  );
}

interface IdempotencyRecord {
  status?: "in_progress" | "completed";
  createdAt?: string;
  responseStatus?: number;
  responseBody?: string;
}

function replayOf(record: IdempotencyRecord | undefined): ReserveResult | null {
  if (
    record?.status === "completed" &&
    typeof record.responseStatus === "number" &&
    typeof record.responseBody === "string"
  ) {
    return {
      kind: "replay",
      outcome: { status: record.responseStatus, bodyJson: record.responseBody },
    };
  }
  return null;
}

/**
 * Constructs an {@link IdempotencyStore} bound to a table and a `routeKey`
 * namespace. The namespace keeps the same client key isolated per operation, so
 * two unrelated routes can never replay each other's outcome even in the
 * (contractually impossible) event of a reused key. `now` (epoch ms) is
 * injectable for tests; routes use the wall clock.
 */
export function createDynamoIdempotencyStore(
  tableName: string,
  routeKey: string,
  options: { now?: () => number } = {},
): IdempotencyStore {
  const now = options.now ?? Date.now;

  async function read(accountId: string, sk: string): Promise<IdempotencyRecord | undefined> {
    const result = await ddbDoc.send(
      new GetCommand({
        TableName: tableName,
        Key: { PK: bookUserPk(accountId), SK: sk },
      }),
    );
    return (result.Item as IdempotencyRecord | undefined) ?? undefined;
  }

  return {
    async reserve(accountId: string, key: string): Promise<ReserveResult> {
      const sk = idempotencySk(routeKey, key);
      const nowMs = now();
      const ttl = Math.floor(nowMs / 1000) + RECORD_TTL_SECONDS;
      try {
        await ddbDoc.send(
          new PutCommand({
            TableName: tableName,
            Item: {
              PK: bookUserPk(accountId),
              SK: sk,
              entity: ENTITY,
              status: "in_progress",
              createdAt: new Date(nowMs).toISOString(),
              ttl,
            },
            // Single-winner: only the first caller for this key may reserve it.
            ConditionExpression: "attribute_not_exists(SK)",
          }),
        );
        return { kind: "reserved" };
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }

      // Someone already holds or completed this key. Read the current record.
      const record = await read(accountId, sk);
      const replay = replayOf(record);
      if (replay) return replay;

      const cutoffMs = nowMs - IDEMPOTENCY_STALE_RESERVATION_MS;
      const createdAtMs = record?.createdAt ? Date.parse(record.createdAt) : Number.NaN;
      if (record?.status !== "in_progress" || !(createdAtMs < cutoffMs)) {
        // A live reservation (or a race where the winner just deleted a failed
        // reservation, or an unreadable timestamp): still in progress.
        return { kind: "in_progress" };
      }

      // Stale reservation: its executor outlived every server-function timeout
      // without completing or releasing. Take it over with a conditional write
      // so exactly one concurrent retry wins; a record completed (or taken
      // over) since our read fails the condition. `createdAt` is always an ISO
      // 8601 UTC string, so string order is time order.
      try {
        await ddbDoc.send(
          new UpdateCommand({
            TableName: tableName,
            Key: { PK: bookUserPk(accountId), SK: sk },
            UpdateExpression: "SET createdAt = :now, #ttl = :ttl",
            ConditionExpression: "#status = :inProgress AND createdAt < :cutoff",
            ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
            ExpressionAttributeValues: {
              ":now": new Date(nowMs).toISOString(),
              ":ttl": ttl,
              ":inProgress": "in_progress",
              ":cutoff": new Date(cutoffMs).toISOString(),
            },
          }),
        );
        return { kind: "reserved" };
      } catch (error) {
        if (!isConditionalCheckFailed(error)) throw error;
      }

      // Lost the takeover: another retry won it, or the record completed since
      // our read (then replay it).
      return replayOf(await read(accountId, sk)) ?? { kind: "in_progress" };
    },

    async complete(
      accountId: string,
      key: string,
      outcome: StoredIdempotentOutcome,
    ): Promise<void> {
      await ddbDoc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: bookUserPk(accountId), SK: idempotencySk(routeKey, key) },
          UpdateExpression:
            "SET #status = :completed, responseStatus = :rs, responseBody = :rb",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":completed": "completed",
            ":rs": outcome.status,
            ":rb": outcome.bodyJson,
          },
        }),
      );
    },

    async release(accountId: string, key: string): Promise<void> {
      // Only free a reservation we still own (in_progress) — never delete a
      // completed record, which must remain replayable.
      try {
        await ddbDoc.send(
          new DeleteCommand({
            TableName: tableName,
            Key: { PK: bookUserPk(accountId), SK: idempotencySk(routeKey, key) },
            ConditionExpression: "#status = :inProgress",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":inProgress": "in_progress" },
          }),
        );
      } catch (error) {
        // A concurrent completion (or expiry) means there is nothing to free.
        if (!isConditionalCheckFailed(error)) throw error;
      }
    },
  };
}
