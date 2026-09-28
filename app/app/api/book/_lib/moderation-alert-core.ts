/**
 * moderation-alert-core.ts — pure recipient resolution, labels, escaping and
 * email text/HTML for the moderation report alert (WP-BE-MODERATION-01,
 * CR1-ungated-branch-review-05 / OD-20).
 *
 * Deliberately dependency-free: no `server-only`, no env reads, no network, no
 * DynamoDB. The env-backed sender lives in `moderation-alert.ts`; this file
 * only turns already-resolved inputs into already-decided strings, so every
 * decision here is unit-tested directly (the `server-only` test trap in
 * app/app/api/CLAUDE.md).
 *
 * Privacy (invariant 17): the email must carry no `details`, no user ids and
 * no email addresses, and no user-supplied string outside the known reason /
 * content-type vocabularies — an unrecognised value renders as a FIXED label,
 * never the raw text. That is enforced by construction here:
 * {@link ModerationAlertReportSummary} has no field for `details`,
 * `reporterUserId` or `targetUserId`, and {@link reasonLabel} /
 * {@link contentTypeLabel} never return anything other than one of the fixed
 * labels below. Every interpolated value that IS rendered (the reportId, the
 * two labels, the two timestamps and the queue link) is still HTML-escaped,
 * as defense in depth.
 */
import { KNOWN_REPORT_CONTENT_TYPES, KNOWN_REPORT_REASONS } from "./safety-core";

// ─── Recipient resolution (invariant 16) ────────────────────────────────────

/** The fallback recipient when nothing is configured (OD-18). */
export const DEFAULT_MODERATION_ALERT_RECIPIENT = "support@chapterflow.ca";

/**
 * `MODERATION_ALERT_EMAIL` when set and non-empty, otherwise the resolved
 * support address, otherwise the hard default. Each candidate is trimmed
 * before the emptiness check so a whitespace-only env value falls through
 * exactly like an absent one.
 */
export function resolveModerationAlertRecipient(candidates: {
  moderationAlertEmail?: string | null | undefined;
  supportAddress?: string | null | undefined;
}): string {
  const configured = (candidates.moderationAlertEmail ?? "").trim();
  if (configured) return configured;
  const support = (candidates.supportAddress ?? "").trim();
  if (support) return support;
  return DEFAULT_MODERATION_ALERT_RECIPIENT;
}

// ─── Labels (invariant 17) ───────────────────────────────────────────────────

const REASON_LABELS: Readonly<Record<(typeof KNOWN_REPORT_REASONS)[number], string>> = {
  harassment: "Harassment",
  spam: "Spam",
  inappropriate_content: "Inappropriate content",
  impersonation: "Impersonation",
  other: "Other",
};

const CONTENT_TYPE_LABELS: Readonly<Record<(typeof KNOWN_REPORT_CONTENT_TYPES)[number], string>> = {
  public_profile: "Public profile",
  reading_pair: "Reading pair",
  gift: "Gift",
};

/** A value outside the known vocabulary renders as this, never as the raw string. */
export const UNRECOGNISED_REASON_LABEL = "Other (unrecognised code)";
export const UNSPECIFIED_CONTENT_TYPE_LABEL = "Unspecified surface";

function isKnownReason(value: string): value is (typeof KNOWN_REPORT_REASONS)[number] {
  return (KNOWN_REPORT_REASONS as readonly string[]).includes(value);
}

function isKnownContentType(value: string): value is (typeof KNOWN_REPORT_CONTENT_TYPES)[number] {
  return (KNOWN_REPORT_CONTENT_TYPES as readonly string[]).includes(value);
}

/** A known `reason` renders as its friendly label; anything else is `UNRECOGNISED_REASON_LABEL`. */
export function reasonLabel(reason: string): string {
  return isKnownReason(reason) ? REASON_LABELS[reason] : UNRECOGNISED_REASON_LABEL;
}

/** A known `contentType` (or none) renders as its friendly label; anything else is `UNSPECIFIED_CONTENT_TYPE_LABEL`. */
export function contentTypeLabel(contentType: string | null): string {
  if (contentType === null) return UNSPECIFIED_CONTENT_TYPE_LABEL;
  return isKnownContentType(contentType) ? CONTENT_TYPE_LABELS[contentType] : UNSPECIFIED_CONTENT_TYPE_LABEL;
}

// ─── Escaping ────────────────────────────────────────────────────────────────

/** Escape the five HTML-significant characters. Applied to every interpolated HTML value. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ─── Respond-by (invariant 18) ───────────────────────────────────────────────

const RESPOND_BY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Filing time (UTC ISO) plus exactly 24 hours, also UTC ISO. */
export function respondByIso(filedAtIso: string): string {
  const filedAtMs = Date.parse(filedAtIso);
  return new Date(filedAtMs + RESPOND_BY_WINDOW_MS).toISOString();
}

// ─── Email content (invariants 17-18) ────────────────────────────────────────

/**
 * Everything the alert is allowed to know about the report. Deliberately
 * narrow: no `details`, no `reporterUserId`, no `targetUserId` — a field that
 * does not exist here cannot leak into the email by a future edit.
 */
export type ModerationAlertReportSummary = {
  reportId: string;
  reason: string;
  contentType: string | null;
  /** ISO 8601 filing time (the report's `createdAt`), UTC. */
  filedAt: string;
};

export type ModerationAlertEmailContent = {
  subject: string;
  textBody: string;
  htmlBody: string;
};

function queueLink(appBaseUrl: string | null | undefined): string | null {
  const trimmed = (appBaseUrl ?? "").trim();
  if (!trimmed) return null;
  return `${trimmed.replace(/\/+$/, "")}/book/admin/reports`;
}

/**
 * Build the subject, text and HTML for one moderation-report alert. Pure: the
 * caller resolves `appBaseUrl` from env first (or passes `undefined`/`null`
 * to omit the link, per invariant 18).
 */
export function buildModerationAlertEmail(
  report: ModerationAlertReportSummary,
  opts: { appBaseUrl?: string | null | undefined } = {},
): ModerationAlertEmailContent {
  const reason = reasonLabel(report.reason);
  const surface = contentTypeLabel(report.contentType);
  const respondBy = respondByIso(report.filedAt);
  const link = queueLink(opts.appBaseUrl);

  const subject = `[ChapterFlow] New moderation report: ${reason}`;

  const textLines = [
    "A new moderation report was filed.",
    "",
    `Report ID: ${report.reportId}`,
    `Reason: ${reason}`,
    `Surface: ${surface}`,
    `Filed: ${report.filedAt} (UTC)`,
    `Respond by: ${respondBy} (UTC)`,
  ];
  if (link) {
    textLines.push("", `Review the queue: ${link}`);
  }
  textLines.push("", "Target response time: 24 hours.");
  const textBody = textLines.join("\n");

  const rows: Array<[string, string]> = [
    ["Report ID", report.reportId],
    ["Reason", reason],
    ["Surface", surface],
    ["Filed", `${report.filedAt} (UTC)`],
    ["Respond by", `${respondBy} (UTC)`],
  ];
  const rowsHtml = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#666;white-space:nowrap">${escapeHtml(label)}</td>` +
        `<td style="padding:4px 0">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const linkHtml = link
    ? `<p><a href="${escapeHtml(link)}">Review the moderation queue</a></p>`
    : "";

  const htmlBody =
    `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px">` +
    `<h2 style="color:#6366f1;margin:0 0 12px">New moderation report</h2>` +
    `<table style="border-collapse:collapse;font-size:14px">${rowsHtml}</table>` +
    linkHtml +
    `<p style="color:#999;font-size:12px;margin-top:24px">Target response time: 24 hours.</p>` +
    `</div>`;

  return { subject, textBody, htmlBody };
}
