import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, bookErr, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  recordNudgeSent,
  releaseNudgeSent,
  getUserActivePair,
} from "@/app/app/api/book/_lib/pair-repo";
import { isBlockedEitherWay } from "@/app/app/api/book/_lib/block-repo";
import { blockRefusalError } from "@/app/app/api/book/_lib/safety-core";
import { createNotification } from "@/app/app/api/book/_lib/notifications-repo";
import { logger } from "@/lib/logging/logger";

export const runtime = "nodejs";

type Params = { params: Promise<{ partnerId: string }> };

export async function POST(req: Request, ctx: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const { partnerId } = await ctx.params;

    const pair = await getUserActivePair(tableName, user.sub);
    if (!pair || pair.partnerId !== partnerId) {
      return bookErr(req, 404, "pair_not_found", "No active pair with this partner");
    }

    // Block enforcement (WP-BE-MODERATION-01, invariant 1). Refuse in BOTH
    // directions: whether the partner blocked this user or this user blocked the
    // partner, a nudge between them is not delivered. This runs BEFORE
    // recordNudgeSent so a refused nudge never burns the sender's one daily slot
    // — otherwise a blocked sender would silently lose their nudge for the day.
    //
    // Blocking normally ENDS an active pair (see POST /book/me/blocks), so this
    // path is the residual: a pair that survived because the block landed while
    // the pair row was mid-write, or a partner who re-paired around it. Belt and
    // braces on the one action whose harm — a phone buzzing on demand from
    // someone you blocked — the client provably cannot filter, because the APNs
    // payload carries no sender identity.
    if (await isBlockedEitherWay(tableName, user.sub, partnerId)) {
      throw blockRefusalError();
    }

    // Atomically claim today's nudge slot. The daily cap is enforced by the
    // conditional write inside recordNudgeSent (not a separate read-then-write), so
    // two concurrent POSTs can't both pass the cap and double-notify the partner
    // (H15). Only the writer that actually claimed the slot proceeds to notify;
    // every other caller (same-day repeat or concurrent racer) gets nudge_limit.
    // `dayKey` is carried through unchanged to `releaseNudgeSent` below — never
    // recomputed — so a release after this call can't land on a different day's
    // marker if the request happens to straddle UTC midnight.
    const { claimed, dayKey } = await recordNudgeSent(tableName, user.sub, partnerId);
    if (!claimed) {
      return bookErr(req, 429, "nudge_limit", "You can only nudge once per day");
    }

    // `actorUserId` is the SECOND, independent half of block enforcement:
    // createNotification refuses to fan out to (or from) a blocked party across
    // all three channels even if a nudge ever reached this line without the
    // check above (e.g. a block placed between that check and here). A genuine
    // delivery error (not a block refusal) is best-effort — it must not fail the
    // nudge, since the sender already spent their slot on an attempt that really
    // happened (CR1-ungated-branch-review-11 covers ONLY the block-refusal case
    // below, not this pre-existing best-effort catch).
    let result: Awaited<ReturnType<typeof createNotification>>;
    try {
      result = await createNotification(tableName, {
        userId: partnerId,
        actorUserId: user.sub,
        type: "partner_nudge",
        title: "Your reading partner nudged you!",
        body: "Time to pick up where you left off.",
      });
    } catch (err) {
      logger.error("partner_nudge_notification_failed", { partnerId, err });
      return bookOk({ sent: true });
    }

    // The actor filter refused delivery (a block landed after the check above
    // but before fan-out). This nudge never reached anyone, so it must not
    // answer `sent: true` and must not silently burn the sender's one slot for
    // the day: release exactly the (partnerId, dayKey) marker THIS request
    // claimed above, then answer the same 403 `blocked` the earlier check uses.
    // A release failure still answers 403 — it only risks a spurious rate-limit
    // until the marker's own TTL clears it, never a false "sent".
    if (result.blockedByActorFilter) {
      try {
        await releaseNudgeSent(tableName, user.sub, partnerId, dayKey);
      } catch (releaseErr) {
        logger.error("partner_nudge_slot_release_failed", { partnerId, dayKey, err: releaseErr });
      }
      throw blockRefusalError();
    }

    // Delivered, or suppressed only by the recipient's own channel
    // preferences — either way the slot was legitimately spent on a real
    // attempt.
    return bookOk({ sent: true });
  });
}
