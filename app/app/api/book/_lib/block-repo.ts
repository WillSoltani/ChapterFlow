import "server-only";

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

import { ddbDoc } from "@/app/app/api/_lib/aws";
import { BookApiError } from "./errors";
import {
  BLOCKED_USER_SK_PREFIX,
  blockedUserSk,
  bookUserPk,
  nowIso,
} from "./keys";
import { MAX_BLOCKED_USERS } from "./safety-core";
import type { BookUserBlockItem } from "./types";

/**
 * block-repo.ts — durable, bidirectionally readable user blocks
 * (WP-BE-MODERATION-01).
 *
 * STORAGE: a block is one row in the BLOCKER's own partition at
 * `BLOCK#<blockedUserId>`. That choice buys two properties at once:
 *
 *  1. Erasure. `eraseUserData` sweeps `bookUserPk(userId)` wholesale, so a
 *     blocker's own block rows are erased with their account and need NO
 *     reverse-pointer (`erasure-pointers-core.test.ts` pins this against the
 *     real `mainPartitionKeysAfterPointerCleanup`).
 *  2. Bidirectional enforcement without a GSI. "Did B block A?" is a point read
 *     of B's partition at `BLOCK#A`, so `isBlockedEitherWay` is two GetItems —
 *     no index, no scan, no fan-out cost that grows with the block list.
 *
 * Blocks carry NO ttl (`retentionPolicyFor("BOOK_USER_BLOCK")` → ttl:false): a
 * safety block that silently lapsed would be worse than one that was never
 * placed, because the user believes it holds.
 */

const ENTITY = "BOOK_USER_BLOCK";

function isConditionalCheckFailed(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  return (
    rec.name === "ConditionalCheckFailedException" ||
    rec.__type === "ConditionalCheckFailedException"
  );
}

function toBlockItem(userId: string, item: Record<string, unknown>): BookUserBlockItem {
  return {
    userId,
    blockedUserId: String(item.blockedUserId ?? ""),
    blockedAt: String(item.blockedAt ?? item.createdAt ?? ""),
    createdAt: String(item.createdAt ?? ""),
  };
}

/** Every account `userId` has blocked, oldest SK first. Bounded by MAX_BLOCKED_USERS. */
export async function listBlockedUsers(
  tableName: string,
  userId: string,
): Promise<BookUserBlockItem[]> {
  const items: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": bookUserPk(userId),
          ":prefix": BLOCKED_USER_SK_PREFIX,
        },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...(res.Items ?? []));
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);

  return items
    .map((item) => toBlockItem(userId, item))
    .filter((item) => item.blockedUserId.length > 0);
}

/** Count of blocks held by `userId` (a COUNT Query — never materializes the rows). */
async function countBlockedUsers(tableName: string, userId: string): Promise<number> {
  let total = 0;
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": bookUserPk(userId),
          ":prefix": BLOCKED_USER_SK_PREFIX,
        },
        Select: "COUNT",
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    total += res.Count ?? 0;
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return total;
}

export type PlaceBlockResult = {
  block: BookUserBlockItem;
  /** False when the block already existed — the request is still a success. */
  created: boolean;
};

/**
 * Place a block. Idempotent by construction: the Put is conditional on the row
 * not existing, and a losing condition check means the block is ALREADY in
 * place, which is the caller's desired end state — so we read the existing row
 * back and report success with `created:false` rather than an error. This is
 * what makes a client retry (same or different `Idempotency-Key`) safe, and it
 * preserves the ORIGINAL `blockedAt` instead of resetting it.
 *
 * The list cap is checked before the write. It is a genuine race (read then
 * write), which is acceptable here: overshooting the 500-row ceiling by a
 * concurrent handful is harmless, whereas a transactional counter would add a
 * hot item to every block. Re-blocking someone already blocked never consumes
 * cap, because the existence check short-circuits first.
 */
export async function placeBlock(
  tableName: string,
  userId: string,
  blockedUserId: string,
): Promise<PlaceBlockResult> {
  const existing = await getBlock(tableName, userId, blockedUserId);
  if (existing) return { block: existing, created: false };

  const count = await countBlockedUsers(tableName, userId);
  if (count >= MAX_BLOCKED_USERS) {
    throw new BookApiError(
      409,
      "block_limit_reached",
      `You can block at most ${MAX_BLOCKED_USERS} accounts. Unblock someone to add another.`,
    );
  }

  const now = nowIso();
  const item: BookUserBlockItem = {
    userId,
    blockedUserId,
    blockedAt: now,
    createdAt: now,
  };

  try {
    await ddbDoc.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          PK: bookUserPk(userId),
          SK: blockedUserSk(blockedUserId),
          entity: ENTITY,
          ...item,
        },
        // Never overwrite an existing block: a concurrent racer that already
        // placed it owns the authoritative blockedAt.
        ConditionExpression: "attribute_not_exists(SK)",
      }),
    );
  } catch (error) {
    if (!isConditionalCheckFailed(error)) throw error;
    const raced = await getBlock(tableName, userId, blockedUserId);
    return { block: raced ?? item, created: false };
  }

  return { block: item, created: true };
}

/**
 * Read one block row, or null. STRONGLY consistent
 * (CR1-ungated-branch-review-06, invariant 24): every caller of `getBlock` —
 * both point reads inside `isBlockedEitherWay`, `placeBlock`'s existence check,
 * and `placeBlock`'s re-read after a lost conditional write — uses this
 * function's result to decide whether a directed action is enforced or a block
 * already exists. An eventually consistent read here can miss a block placed a
 * moment earlier (letting a refused action through), or, on the lost-write
 * re-read, miss the WINNING racer's row and report a fresh `blockedAt` instead
 * of the original one (breaking invariant 6). `getBlock` has exactly these four
 * call sites, all safety-deciding, so the consistency requirement belongs on
 * this one function rather than repeated at each call site.
 */
export async function getBlock(
  tableName: string,
  userId: string,
  blockedUserId: string,
): Promise<BookUserBlockItem | null> {
  const res = await ddbDoc.send(
    new GetCommand({
      TableName: tableName,
      Key: { PK: bookUserPk(userId), SK: blockedUserSk(blockedUserId) },
      ConsistentRead: true,
    }),
  );
  return res.Item ? toBlockItem(userId, res.Item) : null;
}

/**
 * Remove a block. Unconditional and therefore idempotent: unblocking someone
 * who is not blocked is a success no-op, matching the client's
 * `{ "success": true }` contract for `DELETE /book/me/blocks/{userId}`.
 */
export async function removeBlock(
  tableName: string,
  userId: string,
  blockedUserId: string,
): Promise<void> {
  await ddbDoc.send(
    new DeleteCommand({
      TableName: tableName,
      Key: { PK: bookUserPk(userId), SK: blockedUserSk(blockedUserId) },
    }),
  );
}

/**
 * THE enforcement predicate: true when EITHER account has blocked the other.
 *
 * Directed actions between two users are refused symmetrically. Checking only
 * "did the recipient block the sender?" would leave the person who did the
 * blocking able to keep acting on their target, which is the same harm from the
 * other side. Two point reads run in parallel; a self-pair is never blocked.
 */
export async function isBlockedEitherWay(
  tableName: string,
  userA: string,
  userB: string,
): Promise<boolean> {
  if (!userA || !userB || userA === userB) return false;
  const [aBlockedB, bBlockedA] = await Promise.all([
    getBlock(tableName, userA, userB),
    getBlock(tableName, userB, userA),
  ]);
  return aBlockedB !== null || bBlockedA !== null;
}
