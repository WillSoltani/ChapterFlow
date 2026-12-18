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
import { sendModerationReportAlert } from "@/app/app/api/book/_lib/moderation-alert";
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
 *
 * Moderation alert (CR1-ungated-branch-review-05, invariants 13-15): sent at
 * most once per NEW report, AFTER `runIdempotent` resolves and only when
 * `filedReport` was set — which happens only inside `execute`, so only on a
 * fresh, about-to-be-`applied` outcome, never on a `replayed` or
 * `in_progress` one, and never ahead of the 400/429 checks above (both throw
 * before `runIdempotent` is reached or from inside `execute`, so neither ever
 * produces an `applied` outcome). Sending here, AFTER the report is durable,
 * means an alert failure can never release the idempotency reservation: if it
 * sat inside `execute` instead, a throw there would release the reservation
 * `createModerationReport` already committed past, and a same-key retry would
 * file a second report. `sendModerationReportAlert` also never throws by
 * design (it catches internally and reports failure), but this call is
 * guarded anyway so a regression there can never turn an already-filed report
 * into a 5xx.
 */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireActiveBookUser();
    const tableName = await getBookTableName();
    const body = requireBodyObject(await req.json());
    const input = parseModerationReportInput(body, user.sub);

    // Set only inside `execute`, so it is populated exactly when the outcome
    // will be `applied` — the SAME report `createModerationReport` durably
    // wrote, never a replay's.
    let filedReport: { reportId: string; createdAt: string } | undefined;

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
        filedReport = { reportId: report.reportId, createdAt: report.createdAt };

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

    // `filedReport` alone is the whole condition: it is assigned nowhere but
    // inside `execute` above, and `execute` only ever runs when `runIdempotent`
    // is about to produce an `applied` outcome (never for `replayed` or
    // `in_progress`), so a truthy `filedReport` already implies
    // `outcome.kind === "applied"`. An explicit `outcome.kind === "applied"`
    // conjunct here would be redundant with that closure scoping, so it is
    // left out rather than kept as an unpinned condition nothing tests in
    // isolation.
    if (filedReport) {
      try {
        await sendModerationReportAlert({
          reportId: filedReport.reportId,
          reason: input.reason,
          contentType: input.contentType,
          filedAt: filedReport.createdAt,
        });
      } catch {
        // sendModerationReportAlert never throws by design (invariant 14); this
        // catch is belt-and-suspenders so a future regression there still can't
        // fail a response for a report that is already durable and already
        // answered.
      }
    }

    return bookOk(outcome.body, outcome.status);
  });
}
