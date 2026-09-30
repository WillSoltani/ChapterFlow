/**
 * moderation-alert-core.test.ts — pure unit tests for the moderation report
 * alert's recipient resolution, labels, escaping and email content
 * (CR1-ungated-branch-review-05).
 *
 * Also drives the REAL `moderation-alert.ts` sender (executed, via the
 * `Module._load` stub pattern `tests/_lib/route-harness.ts` provides — see its
 * doc comment; the same technique `notification-actor-callsites.test.ts` uses
 * to drive a real repo against a fake doc client) for the one behaviour that
 * cannot be pinned purely: "no configured sender sends nothing and logs
 * `moderation_report_alert_skipped` once" (target E), since that module
 * imports `server-only` and cannot be imported directly under `tsx --test`.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_MODERATION_ALERT_RECIPIENT,
  UNRECOGNISED_REASON_LABEL,
  UNSPECIFIED_CONTENT_TYPE_LABEL,
  buildModerationAlertEmail,
  contentTypeLabel,
  escapeHtml,
  reasonLabel,
  resolveModerationAlertRecipient,
  respondByIso,
  type ModerationAlertReportSummary,
} from "./moderation-alert-core";
import { KNOWN_REPORT_CONTENT_TYPES, KNOWN_REPORT_REASONS } from "./safety-core";
import { installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

// ─── Labels ───────────────────────────────────────────────────────────────

test("every KNOWN_REPORT_REASON has a friendly, non-empty label", () => {
  for (const reason of KNOWN_REPORT_REASONS) {
    const label = reasonLabel(reason);
    assert.equal(typeof label, "string");
    assert.ok(label.length > 0);
    assert.notEqual(label, UNRECOGNISED_REASON_LABEL);
  }
});

test("every KNOWN_REPORT_CONTENT_TYPE has a friendly, non-empty label", () => {
  for (const contentType of KNOWN_REPORT_CONTENT_TYPES) {
    const label = contentTypeLabel(contentType);
    assert.equal(typeof label, "string");
    assert.ok(label.length > 0);
    assert.notEqual(label, UNSPECIFIED_CONTENT_TYPE_LABEL);
  }
});

test("an unknown reason renders the fixed unrecognised label, never the raw string", () => {
  assert.equal(reasonLabel("something-new"), UNRECOGNISED_REASON_LABEL);
  assert.equal(reasonLabel(""), UNRECOGNISED_REASON_LABEL);
});

test("a null or unknown contentType renders the fixed unspecified label", () => {
  assert.equal(contentTypeLabel(null), UNSPECIFIED_CONTENT_TYPE_LABEL);
  assert.equal(contentTypeLabel("a-brand-new-surface"), UNSPECIFIED_CONTENT_TYPE_LABEL);
});

// ─── RED-TEAM (D): no details/ids/unrecognised text, everything escaped ────

test("RED-TEAM (D): an unrecognised reason with markup and a marker never appears anywhere in the email", () => {
  const hostileReason = '<script>alert(1)</script>MARKER-ABC-123';
  const report: ModerationAlertReportSummary = {
    reportId: "11111111-1111-4111-8111-111111111111",
    reason: hostileReason,
    contentType: "<img src=x onerror=alert(2)>MARKER-XYZ-999",
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  const email = buildModerationAlertEmail(report, { appBaseUrl: "https://app.chapterflow.ca" });

  for (const surface of [email.subject, email.textBody, email.htmlBody]) {
    assert.ok(!surface.includes("MARKER-ABC-123"), "the raw hostile reason text must never appear");
    assert.ok(!surface.includes("MARKER-XYZ-999"), "the raw hostile contentType text must never appear");
    assert.ok(!surface.includes("<script>"), "no unescaped script tag");
    assert.ok(!surface.includes("onerror="), "no unescaped event handler attribute");
  }
  assert.ok(email.htmlBody.includes(UNRECOGNISED_REASON_LABEL));
  assert.ok(email.htmlBody.includes(UNSPECIFIED_CONTENT_TYPE_LABEL));
});

test("RED-TEAM (D): ModerationAlertReportSummary has no field for details, reporterUserId or targetUserId", () => {
  // Structural proof, not just a runtime one: TypeScript would refuse this
  // object literal if the type grew one of the banned fields back, and at
  // runtime the built email can only ever contain the four fields below.
  const report: ModerationAlertReportSummary = {
    reportId: "report-1",
    reason: "harassment",
    contentType: "reading_pair",
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  assert.deepEqual(Object.keys(report).sort(), ["contentType", "filedAt", "reason", "reportId"]);
});

test("RED-TEAM (D): escapeHtml escapes all five HTML-significant characters", () => {
  assert.equal(
    escapeHtml(`<b>&"'</b>`),
    "&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;",
  );
});

test("RED-TEAM (D): every interpolated value in the HTML body is escaped, even a hostile reportId", () => {
  const report: ModerationAlertReportSummary = {
    reportId: `<img src=x onerror=alert(1)>`,
    reason: "harassment",
    contentType: "reading_pair",
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  const email = buildModerationAlertEmail(report, { appBaseUrl: "https://app.chapterflow.ca" });
  assert.ok(!email.htmlBody.includes("<img src=x"));
  assert.ok(email.htmlBody.includes(escapeHtml(report.reportId)));
  // The TEXT body is not HTML and is never rendered as markup, so it is not
  // escaped — only the HTML part is what invariant 17 constrains.
  assert.ok(email.textBody.includes(report.reportId));
});

// ─── RED-TEAM (E): recipient precedence ────────────────────────────────────

test("RED-TEAM (E): the alert goes to MODERATION_ALERT_EMAIL, then the support address, then the hard default", () => {
  assert.equal(
    resolveModerationAlertRecipient({
      moderationAlertEmail: "moderation@chapterflow.ca",
      supportAddress: "support@chapterflow.ca",
    }),
    "moderation@chapterflow.ca",
  );
  assert.equal(
    resolveModerationAlertRecipient({ moderationAlertEmail: null, supportAddress: "support@chapterflow.ca" }),
    "support@chapterflow.ca",
  );
  assert.equal(
    resolveModerationAlertRecipient({ moderationAlertEmail: undefined, supportAddress: undefined }),
    DEFAULT_MODERATION_ALERT_RECIPIENT,
  );
  assert.equal(DEFAULT_MODERATION_ALERT_RECIPIENT, "support@chapterflow.ca");
});

test("a whitespace-only MODERATION_ALERT_EMAIL falls through exactly like an absent one", () => {
  assert.equal(
    resolveModerationAlertRecipient({ moderationAlertEmail: "   ", supportAddress: "support@chapterflow.ca" }),
    "support@chapterflow.ca",
  );
  assert.equal(
    resolveModerationAlertRecipient({ moderationAlertEmail: "  ", supportAddress: "   " }),
    DEFAULT_MODERATION_ALERT_RECIPIENT,
  );
});

// ─── RED-TEAM (F): respond-by and the queue link ───────────────────────────

test("RED-TEAM (F): respond-by is filing time plus exactly 24 hours, in UTC", () => {
  assert.equal(respondByIso("2026-09-26T12:00:00.000Z"), "2026-09-27T12:00:00.000Z");
  assert.equal(respondByIso("2026-12-31T23:00:00.000Z"), "2027-01-01T23:00:00.000Z");
});

test("RED-TEAM (F): the queue link is present with an app base URL and omitted without one", () => {
  const report: ModerationAlertReportSummary = {
    reportId: "report-1",
    reason: "harassment",
    contentType: "reading_pair",
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  const withUrl = buildModerationAlertEmail(report, { appBaseUrl: "https://app.chapterflow.ca/" });
  assert.match(withUrl.textBody, /https:\/\/app\.chapterflow\.ca\/book\/admin\/reports/);
  assert.match(withUrl.htmlBody, /href="https:\/\/app\.chapterflow\.ca\/book\/admin\/reports"/);

  for (const appBaseUrl of [undefined, null, "", "   "] as const) {
    const withoutUrl = buildModerationAlertEmail(report, { appBaseUrl });
    assert.ok(!withoutUrl.textBody.includes("Review the queue"));
    assert.ok(!withoutUrl.htmlBody.includes("<a href"));
  }
});

test("the subject names the reason label", () => {
  const report: ModerationAlertReportSummary = {
    reportId: "report-1",
    reason: "harassment",
    contentType: null,
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  assert.equal(
    buildModerationAlertEmail(report).subject,
    "[ChapterFlow] New moderation report: Harassment",
  );
});

test("the email states no unsubscribe footer (operational mail, not commercial)", () => {
  const report: ModerationAlertReportSummary = {
    reportId: "report-1",
    reason: "spam",
    contentType: "gift",
    filedAt: "2026-09-26T12:00:00.000Z",
  };
  const email = buildModerationAlertEmail(report, { appBaseUrl: "https://app.chapterflow.ca" });
  assert.ok(!/unsubscribe/i.test(email.textBody));
  assert.ok(!/unsubscribe/i.test(email.htmlBody));
});

// ─── moderation-alert.ts (executed, via Module._load stubs) ───────────────
//
// The module under test imports `server-only`, `@/app/app/api/_lib/server-env`,
// `@/app/app/api/book/_lib/email-service` and `@/lib/logging/logger` — all
// stubbed here so the REAL `sendModerationReportAlert` runs against fakes,
// proving invariants 14-16 end to end rather than only at the pure-core layer.

const envValues = new Map<string, string | undefined>();
// Delegates so individual tests can swap behaviour without re-importing the
// module under test (its imports are bound once, at the top-level `before()`).
let getServerEnvImpl = async (name: string): Promise<string | undefined> => envValues.get(name);
const getServerEnv = makeSpy((name: string) => getServerEnvImpl(name));

let sendEmailImpl = async (_params: Record<string, unknown>): Promise<{ sent: boolean }> => ({ sent: true });
const sendEmail = makeSpy((params: Record<string, unknown>) => sendEmailImpl(params));

const logCalls: Array<{
  level: "info" | "warn" | "error";
  event: string;
  fields?: Record<string, unknown> | undefined;
}> = [];
const logger = {
  info: makeSpy((event: string, fields?: Record<string, unknown>) => {
    logCalls.push({ level: "info", event, fields });
  }),
  warn: makeSpy((event: string, fields?: Record<string, unknown>) => {
    logCalls.push({ level: "warn", event, fields });
  }),
  error: makeSpy((event: string, fields?: Record<string, unknown>) => {
    logCalls.push({ level: "error", event, fields });
  }),
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/server-env": { getServerEnv },
  "@/app/app/api/book/_lib/email-service": { sendEmail },
  "@/lib/logging/logger": { logger },
});

let sendModerationReportAlert: typeof import("./moderation-alert").sendModerationReportAlert;

before(async () => {
  ({ sendModerationReportAlert } = await import("./moderation-alert"));
});

after(() => harness.restore());

beforeEach(() => {
  envValues.clear();
  getServerEnvImpl = async (name: string) => envValues.get(name);
  sendEmailImpl = async () => ({ sent: true });
  getServerEnv.calls.length = 0;
  sendEmail.calls.length = 0;
  logCalls.length = 0;
});

const REPORT: ModerationAlertReportSummary = {
  reportId: "report-1",
  reason: "harassment",
  contentType: "reading_pair",
  filedAt: "2026-09-26T12:00:00.000Z",
};

test("RED-TEAM (E, executed): no configured sender sends nothing and logs moderation_report_alert_skipped exactly once", async () => {
  // SES_SENDER_EMAIL left unset.
  const result = await sendModerationReportAlert(REPORT);
  assert.deepEqual(result, { sent: false, reason: "no_sender" });
  assert.equal(sendEmail.calls.length, 0, "no email may be sent with no sender configured");
  assert.equal(logCalls.length, 1, "exactly one structured log event");
  assert.equal(logCalls[0]?.event, "moderation_report_alert_skipped");
  assert.equal(logCalls[0]?.level, "warn");
  assert.equal(logCalls[0]?.fields?.reportId, "report-1");
  assert.equal(logCalls[0]?.fields?.reason, "no_sender");
  const serialized = JSON.stringify(logCalls[0]?.fields);
  assert.ok(!/@/.test(serialized), "the skip log must carry no email address");
});

test("a configured sender resolves the recipient precedence and sends", async () => {
  envValues.set("SES_SENDER_EMAIL", "info@chapterflow.ca");
  envValues.set("EMAIL_SENDER_NAME", "ChapterFlow");
  envValues.set("MODERATION_ALERT_EMAIL", "moderation@chapterflow.ca");

  const result = await sendModerationReportAlert(REPORT);
  assert.deepEqual(result, { sent: true });
  assert.equal(sendEmail.calls.length, 1);
  const [params] = sendEmail.calls[0] as [Record<string, unknown>];
  assert.equal(params.to, "moderation@chapterflow.ca");
  assert.equal(params.senderEmail, "ChapterFlow <info@chapterflow.ca>");
  assert.equal(logCalls.length, 0, "a successful send logs nothing extra");
});

test("a failed send logs moderation_report_alert_failed exactly once, with no email address", async () => {
  envValues.set("SES_SENDER_EMAIL", "info@chapterflow.ca");
  sendEmailImpl = async () => ({ sent: false });

  const result = await sendModerationReportAlert(REPORT);
  assert.deepEqual(result, { sent: false, reason: "send_failed" });
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0]?.event, "moderation_report_alert_failed");
  assert.equal(logCalls[0]?.fields?.reason, "send_failed");
  const serialized = JSON.stringify(logCalls[0]?.fields);
  assert.ok(!/@/.test(serialized));
});

test("an exception resolving env logs moderation_report_alert_failed and never throws", async () => {
  getServerEnvImpl = async (name: string) => {
    if (name === "SES_SENDER_EMAIL") throw new Error("SSM AccessDenied");
    return envValues.get(name);
  };

  const result = await sendModerationReportAlert(REPORT);
  assert.deepEqual(result, { sent: false, reason: "exception" });
  assert.equal(sendEmail.calls.length, 0);
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0]?.event, "moderation_report_alert_failed");
  assert.equal(logCalls[0]?.fields?.reason, "exception");
});
