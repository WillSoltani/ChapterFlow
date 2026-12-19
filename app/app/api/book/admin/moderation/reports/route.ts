import "server-only";

import { requireAdminUser } from "@/app/app/api/book/_lib/admin-auth";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  MODERATION_REPORT_STATUSES,
  type ModerationReportStatus,
} from "@/app/app/api/book/_lib/keys";
import {
  MODERATION_REPORT_PAGE_SIZE_DEFAULT,
  MODERATION_REPORT_PAGE_SIZE_MAX,
  listModerationReports,
} from "@/app/app/api/book/_lib/moderation-repo";
import { parseModerationCursor } from "@/app/app/api/book/_lib/safety-core";

export const runtime = "nodejs";

/**
 * `GET /app/api/book/admin/moderation/reports?status=&limit=&cursor=`
 *
 * The human end of invariant 3: this is where a filed report becomes visible to
 * a person. Deliberately minimal — a list and a status filter, no UI — but it is
 * the thing that makes "a report reaches a human" true rather than aspirational.
 *
 * Gated by `requireAdminUser`, the same guard the other 40+ admin routes use
 * (active-account check, then Cognito admin-group membership). Report contents
 * name third parties, so there is no non-admin view of this data anywhere.
 */
export async function GET(req: Request) {
  return withBookApiErrors(req, async () => {
    await requireAdminUser();
    const tableName = await getBookTableName();

    const url = new URL(req.url);
    const requestedStatus = url.searchParams.get("status") ?? "received";
    if (!MODERATION_REPORT_STATUSES.includes(requestedStatus as ModerationReportStatus)) {
      throw new BookApiError(
        400,
        "invalid_status",
        `status must be one of: ${MODERATION_REPORT_STATUSES.join(", ")}.`,
      );
    }
    const status = requestedStatus as ModerationReportStatus;

    const rawLimit = Number(url.searchParams.get("limit") ?? MODERATION_REPORT_PAGE_SIZE_DEFAULT);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MODERATION_REPORT_PAGE_SIZE_MAX, Math.floor(rawLimit)))
      : MODERATION_REPORT_PAGE_SIZE_DEFAULT;

    // Bound length + charset BEFORE the cursor is base64url-decoded and
    // JSON.parse'd (listModerationReports) — an unbounded query param must
    // not reach that decode/parse work unvalidated.
    const cursor = parseModerationCursor(url.searchParams.get("cursor"));

    const page = await listModerationReports(tableName, status, {
      limit,
      cursor,
    });

    return bookOk({
      status,
      reports: page.reports,
      nextCursor: page.nextCursor,
    });
  });
}
