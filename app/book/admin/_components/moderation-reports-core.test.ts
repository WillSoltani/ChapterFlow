import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MODERATION_REPORT_STATUS_TABS,
  countOverdue,
  isReportOverdue,
  navLinksToReports,
  queueSummaryText,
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

test("countOverdue sums only the received-and-stale rows", () => {
  const reports = [
    { status: "received" as const, createdAt: "2026-09-26T00:00:00.000Z" }, // overdue
    { status: "received" as const, createdAt: "2026-09-27T11:00:00.000Z" }, // not overdue
    { status: "actioned" as const, createdAt: "2000-01-01T00:00:00.000Z" }, // never overdue
    { status: "received" as const, createdAt: "2026-09-01T00:00:00.000Z" }, // overdue
  ];
  assert.equal(countOverdue(reports, NOW), 2);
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
