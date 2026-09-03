import "server-only";

import { requireActiveBookUser } from "@/app/app/api/book/_lib/account-guard";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import {
  bookErr,
  bookOk,
  enforceDailyUserLimit,
  requireBodyObject,
  withBookApiErrors,
} from "@/app/app/api/book/_lib/http";
import { IDEMPOTENCY_HEADER, runIdempotent } from "@/app/app/api/book/_lib/idempotency-core";
import { createDynamoIdempotencyStore } from "@/app/app/api/book/_lib/idempotency-repo";
import { bookUserPk, moderationReportLimitSk } from "@/app/app/api/book/_lib/keys";
import { createModerationReport } from "@/app/app/api/book/_lib/moderation-repo";
import { DAILY_REPORT_LIMIT, parseModerationReportInput } from "@/app/app/api/book/_lib/safety-core";

export const runtime = "nodejs";

/**
 * `POST /app/api/book/moderation/reports` — file a moderation report.
 *
 * Wire contract (shipped iOS `Endpoints.submitReport`):
 *   request  `{ targetUserId, contentId, contentType, reason, details }`
 *            (all nullable except `reason`; at least one of targetUserId /
 *            contentId must be present)
 *   response 201 `{ "reportId": "<string>", "status": "received" }`
 *   429      the standard `{ "error": { "code": "rate_limited", … } }` envelope
 *
 * This is the route that makes the App Store UGC obligation real: a report
 * written here lands in a queue partition an admin lists and closes through
 * `/book/admin/moderation/reports`. Until it existed the client's "our safety
 * team has it" branch was unreachable in production.
 *
 * Note the route lives OUTSIDE `me/` — a report is not the reporter's data.
 * That is also why the record is keyed outside their partition and survives
 * their erasure (moderation-repo.ts / docs/DATA-RETENTION.md).
 *
 * Ordering inside the idempotent block matters: validation runs BEFORE the
 * reservation is consumed (a 400 must stay retryable, and `runIdempotent`
 * releases the key on a throw anyway), while the rate-limit increment runs
 * INSIDE it, so a network retry of an already-counted report replays the stored
 * 201 without consuming a second unit of the reporter's daily quota.
 */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const body = requireBodyObject(await req.json());
    const input = parseModerationReportInput(body, user.sub);

    const store = createDynamoIdempotencyStore(tableName, "moderation-reports.post");
    const outcome = await runIdempotent({
      store,
      accountId: user.sub,
      key: req.headers.get(IDEMPOTENCY_HEADER),
      execute: async () => {
        // Abuse control on the abuse channel itself: a report costs the reporter
        // one of DAILY_REPORT_LIMIT units per UTC day. The counter is a
        // conditional increment (not read-then-write), so concurrent submissions
        // cannot both pass a stale count.
        await enforceDailyUserLimit({
          tableName,
          userPk: bookUserPk(user.sub),
          counterSk: moderationReportLimitSk(new Date().toISOString().slice(0, 10)),
          limit: DAILY_REPORT_LIMIT,
          entity: "BOOK_MODERATION_REPORT_COUNT",
          resource: "moderation reports",
        });

        const report = await createModerationReport(tableName, {
          ...input,
          reporterUserId: user.sub,
        });

        return { status: 201, body: { reportId: report.reportId, status: report.status } };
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
