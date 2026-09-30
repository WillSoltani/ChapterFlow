import "server-only";

/**
 * moderation-alert.ts — the env-backed sender for the moderation report alert
 * (WP-BE-MODERATION-01, CR1-ungated-branch-review-05 / OD-20).
 *
 * This is the ONE thing the route calls; every decision it makes is either
 * delegated to the pure `moderation-alert-core.ts` (recipient, labels,
 * escaping, content) or to the shared `sendEmail` helper (never edited here).
 *
 * The whole function is wrapped so it can NEVER throw (invariant 14): a
 * regression that makes `getServerEnv` reject (SSM misconfiguration,
 * `server-env.ts:73`) or `buildModerationAlertEmail` throw must still let the
 * caller's already-durable report answer 201. A skipped or failed alert is
 * never silent (invariant 15): exactly one structured log line,
 * `moderation_report_alert_skipped` (no sender configured) or
 * `moderation_report_alert_failed` (send returned `sent:false`, or an
 * exception), carrying `reportId` and a reason code — never an email address
 * or a user id.
 */
import { getServerEnv } from "@/app/app/api/_lib/server-env";
import { sendEmail } from "@/app/app/api/book/_lib/email-service";
import { logger } from "@/lib/logging/logger";
import {
  buildModerationAlertEmail,
  resolveModerationAlertRecipient,
  type ModerationAlertReportSummary,
} from "@/app/app/api/book/_lib/moderation-alert-core";

export type ModerationAlertResult =
  | { sent: true }
  | { sent: false; reason: string };

/**
 * Send exactly one moderation-report alert email. Call this ONLY after the
 * report is durable (invariant 13) — never from inside the idempotent
 * `execute` block, so a failure here can never release the idempotency
 * reservation and cause a same-key retry to file a second report (invariant
 * 14; see the route's "Where the alert may sit" comment).
 */
export async function sendModerationReportAlert(
  report: ModerationAlertReportSummary,
): Promise<ModerationAlertResult> {
  try {
    const [moderationAlertEmail, supportAddress, senderEmail, senderName, configurationSet, appBaseUrl] =
      await Promise.all([
        getServerEnv("MODERATION_ALERT_EMAIL"),
        getServerEnv("EMAIL_SUPPORT_ADDRESS"),
        getServerEnv("SES_SENDER_EMAIL"),
        getServerEnv("EMAIL_SENDER_NAME"),
        getServerEnv("SES_CONFIGURATION_SET"),
        getServerEnv("CHAPTERFLOW_APP_BASE_URL"),
      ]);

    if (!senderEmail) {
      // No SES identity configured: nothing CAN be sent. Not an error the
      // report should ever surface, but it must not be silent.
      logger.warn("moderation_report_alert_skipped", {
        reportId: report.reportId,
        reason: "no_sender",
      });
      return { sent: false, reason: "no_sender" };
    }

    const to = resolveModerationAlertRecipient({ moderationAlertEmail, supportAddress });
    const { subject, textBody, htmlBody } = buildModerationAlertEmail(report, { appBaseUrl });

    const result = await sendEmail({
      to,
      subject,
      textBody,
      htmlBody,
      senderEmail: senderName ? `${senderName} <${senderEmail}>` : senderEmail,
      ...(configurationSet ? { configurationSet } : {}),
    });

    if (!result.sent) {
      logger.warn("moderation_report_alert_failed", {
        reportId: report.reportId,
        reason: "send_failed",
      });
      return { sent: false, reason: "send_failed" };
    }
    return { sent: true };
  } catch (error: unknown) {
    // Anything above can throw (getServerEnv rethrows SSM errors when
    // SSM_PARAMETER_PREFIX is set) — a failed alert, never a failed report.
    logger.error("moderation_report_alert_failed", {
      reportId: report.reportId,
      reason: "exception",
      err: error,
    });
    return { sent: false, reason: "exception" };
  }
}
