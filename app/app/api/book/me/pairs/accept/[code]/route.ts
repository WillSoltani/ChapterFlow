import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { bookOk, bookErr, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { acceptPairInvite } from "@/app/app/api/book/_lib/pair-repo";
import { isBlockedEitherWay } from "@/app/app/api/book/_lib/block-repo";
import { blockRefusalError } from "@/app/app/api/book/_lib/safety-core";

export const runtime = "nodejs";

type Params = { params: Promise<{ code: string }> };

export async function POST(req: Request, ctx: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const { code } = await ctx.params;
    const normalized = code.trim().toUpperCase();

    // Block enforcement (WP-BE-MODERATION-01, invariant 1). A pair invite is an
    // untargeted CODE — `createPairInvite` names no recipient — so there is
    // nothing to check when an invite is created; the only moment both parties
    // are known is here, once the invite row has been read. The guard is handed
    // to the repo for that reason, and refuses in BOTH directions: neither a
    // blocked person nor the person who blocked them may (re-)form a pair.
    const result = await acceptPairInvite(tableName, normalized, user.sub, {
      assertNotBlocked: async (inviterUserId) => {
        if (await isBlockedEitherWay(tableName, user.sub, inviterUserId)) {
          throw blockRefusalError();
        }
      },
    });
    if (result.error) {
      return bookErr(req, 400, "pair_error", result.error);
    }

    return bookOk({ pair: result.pair, accepted: true });
  });
}
