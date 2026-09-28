import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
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
import { deleteActorNotifications } from "@/app/app/api/book/_lib/notifications-repo";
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
 *
 *     The block row placement itself stays idempotent even when this step
 *     fails (placeBlock's own conditional write already committed and is
 *     never undone), but a failed pair-end THROWS rather than being swallowed
 *     into a 200: `runIdempotent` then releases the reservation instead of
 *     storing an outcome, so a same-key retry re-attempts EXACTLY the pair-end
 *     step (placeBlock is a safe no-op on replay) instead of replaying a
 *     stale "success" while the partner's client keeps showing a dead pair
 *     forever.
 *
 *  3. The blocked user's pre-block in-app notifications leave the blocker's
 *     inbox (CR1-ungated-branch-review-12, invariant 29), AFTER the block row
 *     and any pair-end are durable and BEFORE the 200. Same rule as the pair
 *     end: a failed cleanup THROWS, storing no idempotency outcome, so a
 *     same-key retry re-attempts exactly this step.
 *
 *     Only a fully applied block — block row, pair end, AND inbox cleanup all
 *     durable — answers 200.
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
        // the block is durable: the block row itself is never undone by a
        // failure here (the safety-critical half already stands, and the
        // nudge / invite-accept / gift-claim enforcement points refuse the
        // pair's directed actions regardless of whether the row was ended).
        // deletePair is itself idempotent and ends BOTH sides.
        //
        // A failure here must NOT be swallowed into the 200 below: doing so
        // would let runIdempotent store "200" as this key's outcome, so a
        // same-key retry would replay that stale success without ever
        // re-attempting the pair end — leaving the PARTNER's client showing an
        // active pair forever. Throwing instead propagates out of `execute`,
        // which makes runIdempotent release the reservation (no outcome
        // stored), so a retry with the same key re-runs this exact step.
        try {
          const pair = await getUserActivePair(tableName, user.sub);
          if (pair && pair.partnerId === targetUserId) {
            await deletePair(tableName, user.sub, targetUserId);
          }
        } catch (err) {
          logger.error("block_end_pair_failed", { err });
          // 502, not 500: this is a failed downstream DynamoDB write, the same
          // class of failure search-index-builder.ts and ops-failures/route.ts
          // already report as 502. Throwing here (instead of returning) is what
          // matters for the retry: runIdempotent stores no outcome for a key
          // whose execute() threw, so it releases the reservation and a
          // same-key retry re-runs this exact step rather than replaying a
          // stored response — see idempotency-core.ts:103-107.
          throw new BookApiError(
            502,
            "block_pair_end_failed",
            "The block was placed, but ending the active pair failed. Retry this request.",
          );
        }

        // Clear the blocked user's pre-block notifications from this account's
        // inbox (CR1-ungated-branch-review-12, invariant 29). Deliberately AFTER
        // the block row (and any pair-end) are durable, and BEFORE the 200 — the
        // same "throw, don't swallow" rule as the pair-end step above: a failed
        // cleanup must not report success, or a same-key retry would replay a
        // stored 200 without ever re-attempting the cleanup, leaving the blocked
        // user's rows sitting in the blocker's inbox forever.
        try {
          await deleteActorNotifications(tableName, user.sub, targetUserId);
        } catch (err) {
          logger.error("block_inbox_cleanup_failed", { err });
          throw new BookApiError(
            502,
            "block_inbox_cleanup_failed",
            "The block was placed, but clearing the blocked user's notifications failed. Retry this request.",
          );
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
