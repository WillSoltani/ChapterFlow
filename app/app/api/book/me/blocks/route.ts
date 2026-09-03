import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  bookErr,
  bookOk,
  requireBodyObject,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { IDEMPOTENCY_HEADER, runIdempotent } from "@/app/app/api/book/_lib/idempotency-core";
import { createDynamoIdempotencyStore } from "@/app/app/api/book/_lib/idempotency-repo";
import { listBlockedUsers, placeBlock } from "@/app/app/api/book/_lib/block-repo";
import { deletePair, getUserActivePair } from "@/app/app/api/book/_lib/pair-repo";
import { parseBlockTargetUserId } from "@/app/app/api/book/_lib/safety-core";
import { logger } from "@/lib/logging/logger";

export const runtime = "nodejs";

/**
 * `POST /app/api/book/me/blocks` — block a user.
 *
 * Wire contract (shipped iOS client, `Endpoints.blockUser`):
 *   request  `{ "userId": "<string>" }`
 *   response 200 `{ "success": true }`
 *
 * Two safety properties beyond the write itself:
 *
 *  1. Idempotent. The client stamps the outbox row's stable id as
 *     `Idempotency-Key`, so a retry after an ambiguous failure replays the first
 *     outcome instead of placing a second block. `placeBlock` is independently
 *     idempotent too (conditional Put, existing row wins), so even a request
 *     that arrives with NO key — an older build, or a key expired from the
 *     24h dedupe ledger — cannot duplicate a block or reset its `blockedAt`.
 *  2. Blocking someone you are paired with ENDS the pair, server-side. The
 *     acting client already hides the pair locally, but the PARTNER's client
 *     would otherwise keep showing an active pair (and keep offering
 *     partner-directed controls) until it happened to refetch something that
 *     failed. Ending it on the server is what makes both sides agree.
 */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const body = requireBodyObject(await req.json());
    const targetUserId = parseBlockTargetUserId(body.userId, user.sub);

    const store = createDynamoIdempotencyStore(tableName, "blocks.post");
    const outcome = await runIdempotent({
      store,
      accountId: user.sub,
      key: req.headers.get(IDEMPOTENCY_HEADER),
      execute: async () => {
        await placeBlock(tableName, user.sub, targetUserId);

        // End an active pair with the person just blocked. Deliberately AFTER
        // the block is durable: if this step fails the block still stands (the
        // safety-critical half), and the nudge / invite-accept / gift-claim
        // enforcement points refuse the pair's directed actions regardless.
        // deletePair is itself idempotent and ends BOTH sides.
        try {
          const pair = await getUserActivePair(tableName, user.sub);
          if (pair && pair.partnerId === targetUserId) {
            await deletePair(tableName, user.sub, targetUserId);
          }
        } catch (err) {
          logger.error("block_end_pair_failed", { err });
        }

        return { status: 200, body: { success: true } };
      },
    });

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

/**
 * `GET /app/api/book/me/blocks` — the caller's block list.
 *
 * Response 200 `{ "blockedUsers": [ { "userId", "blockedAt" } ] }`. The key is
 * `userId` (not the house-style `id`): the iOS `BlockedUser` decoder tolerates
 * several spellings precisely because a mis-keyed list would decode to empty
 * and render blocked users as UNBLOCKED, so the documented spelling is emitted
 * first and exactly.
 */
export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const blocks = await listBlockedUsers(tableName, user.sub);
    return bookOk({
      blockedUsers: blocks.map((block) => ({
        userId: block.blockedUserId,
        blockedAt: block.blockedAt,
      })),
    });
  });
}
