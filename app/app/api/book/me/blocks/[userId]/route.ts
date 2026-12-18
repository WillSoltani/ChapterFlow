import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { removeBlock } from "@/app/app/api/book/_lib/block-repo";
import { parseBlockTargetUserId } from "@/app/app/api/book/_lib/safety-core";

export const runtime = "nodejs";

type Params = { params: Promise<{ userId: string }> };

/**
 * `DELETE /app/api/book/me/blocks/{userId}` — unblock a user.
 *
 * Response 200 `{ "success": true }` (shipped iOS `Endpoints.unblockUser`).
 *
 * No `Idempotency-Key` handling here on purpose: the delete is unconditional,
 * so repeating it is already a success no-op with the same observable end state
 * — a dedupe ledger would add a row and a failure mode without changing any
 * outcome. Unblocking someone who was never blocked is likewise a 200, matching
 * what the client's local state expects after it optimistically un-hid them.
 *
 * The path segment goes through the same validator as the POST body, so an
 * over-long or self-targeted id is a 400 here too rather than a wasted write.
 */
export async function DELETE(req: Request, ctx: Params) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const { userId } = await ctx.params;
    const targetUserId = parseBlockTargetUserId(userId, user.sub);

    await removeBlock(tableName, user.sub, targetUserId);
    return bookOk({ success: true });
  });
}
