import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MODERATION_REPORT_STATUS_TABS,
  countOverdue,
  isReportOverdue,
  navLinksToReports,
  queueSummaryText,
  reportAgeText,
  statusLabel,
} from "./moderation-reports-core";

const NOW = Date.parse("2026-09-27T12:00:00.000Z");

// ─── RED-TEAM (G): overdue ──────────────────────────────────────────────────

test("RED-TEAM (G): a received report older than 24 hours is overdue, closed reports never are", () => {
  const old = { status: "received" as const, createdAt: "2026-09-26T11:59:00.000Z" }; // > 24h
  const fresh = { status: "received" as const, createdAt: "2026-09-27T00:00:00.000Z" }; // < 24h
  const exactlyAtEdge = { status: "received" as const, createdAt: "2026-09-26T12:00:00.000Z" }; // == 24h, not over

  assert.equal(isReportOverdue(old, NOW), true);
  assert.equal(isReportOverdue(fresh, NOW), false);
  assert.equal(isReportOverdue(exactlyAtEdge, NOW), false, "exactly 24h is not yet OVER 24h");

  for (const status of ["reviewed", "dismissed", "actioned"] as const) {
    assert.equal(
      isReportOverdue({ status, createdAt: "2000-01-01T00:00:00.000Z" }, NOW),
      false,
      `${status} reports are never overdue no matter how old`,
    );
  }
});

test("an unparseable createdAt is unknown", () => {
  // Unknown is not "not overdue" (V0-09 B): the answer is null, so a caller can
  // tell it apart from a definite false.
  const bad = { status: "received" as const, createdAt: "not-a-date" };
  assert.equal(isReportOverdue(bad, NOW), null);
  assert.equal(isReportOverdue({ ...bad, createdAt: "" }, NOW), null);
  // A closed report is definitely not overdue whatever its timestamp says.
  assert.equal(isReportOverdue({ status: "actioned", createdAt: "not-a-date" }, NOW), false);
  // Known answers stay booleans.
  assert.equal(isReportOverdue({ status: "received", createdAt: "2026-09-27T00:00:00.000Z" }, NOW), false);
  // An unknown row is never counted as overdue.
  assert.deepEqual(countOverdue([bad, { status: "received", createdAt: "2026-09-01T00:00:00.000Z" }], NOW), {
    overdue: 1,
    unknown: 1,
  });
  assert.deepEqual(countOverdue([bad], NOW), { overdue: 0, unknown: 1 });
});

test("countOverdue sums only the received-and-stale rows", () => {
  const reports = [
    { status: "received" as const, createdAt: "2026-09-26T00:00:00.000Z" }, // overdue
    { status: "received" as const, createdAt: "2026-09-27T11:00:00.000Z" }, // not overdue
    { status: "actioned" as const, createdAt: "2000-01-01T00:00:00.000Z" }, // never overdue
    { status: "received" as const, createdAt: "2026-09-01T00:00:00.000Z" }, // overdue
  ];
  assert.deepEqual(countOverdue(reports, NOW), { overdue: 2, unknown: 0 });
});

// ─── V0-09 B: a loaded row of unknown age is never summarised as "none overdue" ──

test("V0-09 B: an unknown-age-only page with nothing left to load never says 'none overdue'", () => {
  const reports = [{ status: "received" as const, createdAt: "not-a-date" }];
  const summary = queueSummaryText({
    visibleCount: reports.length,
    overdueCount: countOverdue(reports, NOW),
    hasMore: false,
  });
  assert.ok(!/none overdue/i.test(summary), `unknown age must not read as none overdue: ${summary}`);
  assert.match(summary, /overdue status unknown for 1 report with an unreadable filing time/);
  assert.match(summary, /^1 reports \(/);
});

test("V0-09 B: a mixed page states the overdue floor AND the unknown-age rows", () => {
  const reports = [
    { status: "received" as const, createdAt: "2026-09-01T00:00:00.000Z" }, // overdue
    { status: "received" as const, createdAt: "" }, // unknown
    { status: "received" as const, createdAt: "nope" }, // unknown
    { status: "received" as const, createdAt: "2026-09-27T11:00:00.000Z" }, // not overdue
  ];
  const summary = queueSummaryText({
    visibleCount: reports.length,
    overdueCount: countOverdue(reports, NOW),
    hasMore: true,
  });
  assert.ok(!/none overdue/i.test(summary));
  assert.match(summary, /1 overdue/);
  assert.match(summary, /overdue status unknown for 2 reports with an unreadable filing time/);
  assert.match(summary, /4\+ reports loaded/);
  assert.match(summary, /More reports are not loaded/);
});

test("V0-09 B: a page of only closed or in-window rows still states a real zero", () => {
  const reports = [
    { status: "actioned" as const, createdAt: "not-a-date" }, // closed: definitely not overdue
    { status: "received" as const, createdAt: "2026-09-27T11:00:00.000Z" },
  ];
  const summary = queueSummaryText({
    visibleCount: reports.length,
    overdueCount: countOverdue(reports, NOW),
    hasMore: false,
  });
  assert.match(summary, /^2 reports \(none overdue\)\.$/);
});

// ─── RED-TEAM (H): honest summary ──────────────────────────────────────────

test("RED-TEAM (H): with more pages to load, the summary never states a total or claims nothing is overdue", () => {
  const summary = queueSummaryText({ visibleCount: 25, overdueCount: 0, hasMore: true });
  assert.ok(!/^25 reports/.test(summary), "must not state a bare total while more remain");
  assert.match(summary, /25\+ reports loaded/);
  assert.ok(!/none overdue/i.test(summary), "zero-among-loaded must never read as 'none overdue'");
  assert.match(summary, /overdue status unknown for reports not yet loaded/);
  assert.match(summary, /More reports are not loaded/);
});

test("a positive overdue count while more remain is stated as a floor, not a total", () => {
  const summary = queueSummaryText({ visibleCount: 25, overdueCount: 3, hasMore: true });
  assert.match(summary, /3 overdue/);
  assert.match(summary, /25\+ reports loaded/);
});

test("with nothing left to load, the summary may state the real total and a real zero", () => {
  const summary = queueSummaryText({ visibleCount: 4, overdueCount: 0, hasMore: false });
  assert.match(summary, /^4 reports \(none overdue\)\.$/);
});

test("statusLabel and the tab order cover exactly the four statuses, received first", () => {
  assert.deepEqual(MODERATION_REPORT_STATUS_TABS, ["received", "reviewed", "dismissed", "actioned"]);
  assert.equal(statusLabel("received"), "Received");
  assert.equal(statusLabel("actioned"), "Actioned");
});

// ─── RED-TEAM (K): reachability (pure half; the nav list itself is read from
// AdminShell.tsx in ModerationReportsClient.test.tsx, which already loads a
// DOM/React environment) ───────────────────────────────────────────────────

test("navLinksToReports finds an entry whose href is exactly /book/admin/reports", () => {
  assert.equal(navLinksToReports([{ href: "/book/admin/reports", label: "Reports" }]), true);
  assert.equal(navLinksToReports([{ href: "/book/admin/moderation", label: "Moderation" }]), false);
  assert.equal(navLinksToReports([]), false);
});

// ─── invariant 20: per-row age (reviewer round-1 IMPORTANT finding) ────────

test("invariant 20: reportAgeText reads minutes, hours and days since filing", () => {
  assert.equal(reportAgeText("2026-09-27T11:59:00.000Z", NOW), "1m ago");
  assert.equal(reportAgeText("2026-09-27T11:30:00.000Z", NOW), "30m ago");
  assert.equal(reportAgeText("2026-09-27T09:00:00.000Z", NOW), "3h ago");
  assert.equal(reportAgeText("2026-09-24T12:00:00.000Z", NOW), "3d ago");
  assert.equal(reportAgeText(new Date(NOW).toISOString(), NOW), "just now");
});

test("invariant 20: reportAgeText never goes negative on clock skew and never throws on a bad timestamp", () => {
  // createdAt slightly in the FUTURE relative to `now` (clock skew) must clamp,
  // never read as a negative age.
  assert.equal(reportAgeText("2026-09-27T12:05:00.000Z", NOW), "just now");
  assert.equal(reportAgeText("not-a-date", NOW), "unknown age");
});
