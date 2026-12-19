import "server-only";

import { requireAdminUser } from "@/app/app/api/book/_lib/admin-auth";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  bookOk,
  requireBodyObject,
  requireString,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { type ModerationReportStatus } from "@/app/app/api/book/_lib/keys";
import { setModerationReportStatus } from "@/app/app/api/book/_lib/moderation-repo";
import { parseModerationReportId } from "@/app/app/api/book/_lib/safety-core";

export const runtime = "nodejs";

type Params = { params: Promise<{ reportId: string }> };

/**
 * Statuses an admin may SET. `received` is excluded deliberately: it is the
 * status the report is filed with, and re-opening a closed report would erase
 * the record of who closed it and when. Closing is one-way; a fresh concern
 * gets a fresh report.
 */
const CLOSING_STATUSES: readonly ModerationReportStatus[] = ["reviewed", "dismissed", "actioned"];

const REVIEW_NOTE_MAX_LENGTH = 1000;

/**
 * `PATCH /app/api/book/admin/moderation/reports/{reportId}`
 *   body `{ "status": "reviewed" | "dismissed" | "actioned", "note": string? }`
 *
 * Closes one report. Behind `requireAdminUser` like every other admin route.
 * The status move is transactional in the repo, so two admins acting at once
 * produce one winner and one 409 `report_conflict` rather than a report that
 * appears in two queues.
 */
export async function PATCH(req: Request, ctx: Params) {
  return withBookApiErrors(req, async () => {
    const admin = await requireAdminUser();
    const tableName = await getBookTableName();
    const { reportId: rawReportId } = await ctx.params;
    // Bound length + charset BEFORE reportId reaches moderationReportLookupPk
    // (moderation-repo.ts) — an unbounded path segment must not become an
    // unbounded DynamoDB key.
    const reportId = parseModerationReportId(rawReportId);

    const body = requireBodyObject(await req.json());
    const status = requireString(body.status, "status", { maxLength: 32 });
    if (!CLOSING_STATUSES.includes(status as ModerationReportStatus)) {
      throw new BookApiError(
        400,
        "invalid_status",
        `status must be one of: ${CLOSING_STATUSES.join(", ")}.`,
      );
    }

    const note =
      body.note === undefined || body.note === null
        ? null
        : requireString(body.note, "note", { minLength: 0, maxLength: REVIEW_NOTE_MAX_LENGTH });

    const report = await setModerationReportStatus(
      tableName,
      reportId,
      status as ModerationReportStatus,
      admin.sub,
      note,
    );

    return bookOk({ report });
  });
}
