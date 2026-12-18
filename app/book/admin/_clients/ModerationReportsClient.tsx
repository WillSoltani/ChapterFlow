"use client";

import { useCallback, useEffect, useState } from "react";
import { Flag } from "lucide-react";
import { adminGet, adminPatch } from "@/app/book/admin/_components/admin-api";
import { AdminCard, PageHeader } from "@/app/book/admin/_components/AdminCard";
import { ErrorAlert } from "@/app/book/admin/_components/ErrorAlert";
import { EmptyState } from "@/components/ui/EmptyState";
import { BookClientError } from "@/lib/client/book-api";
import {
  MODERATION_REPORT_STATUS_TABS,
  countOverdue,
  isReportOverdue,
  queueSummaryText,
  reportAgeText,
  statusLabel,
  type ModerationReportStatus,
} from "@/app/book/admin/_components/moderation-reports-core";

type ModerationReportItem = {
  reportId: string;
  reporterUserId: string;
  targetUserId: string | null;
  contentId: string | null;
  contentType: string | null;
  reason: string;
  details: string | null;
  status: ModerationReportStatus;
  createdAt: string;
  updatedAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
};

type ReportsResponse = {
  status: ModerationReportStatus;
  reports: ModerationReportItem[];
  nextCursor: string | null;
};

/** Statuses an admin may CLOSE a report into. `received` is the filed state, not a target. */
const CLOSING_STATUSES: readonly ModerationReportStatus[] = ["reviewed", "dismissed", "actioned"];
const REVIEW_NOTE_MAX_LENGTH = 1000;

function listPath(status: ModerationReportStatus, cursor: string | null): string {
  const params = new URLSearchParams({ status, limit: "25" });
  if (cursor) params.set("cursor", cursor);
  return `/moderation/reports?${params.toString()}`;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof BookClientError) return err.message;
  if (err instanceof Error) return err.message;
  return fallback;
}

function formatDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString();
}

export function ModerationReportsClient() {
  const [status, setStatus] = useState<ModerationReportStatus>("received");
  const [reports, setReports] = useState<ModerationReportItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Which load the current `loadError` belongs to, so Retry re-issues the
  // SAME failed request instead of a load-more call carrying a stale cursor
  // for the wrong status (invariant 21).
  const [loadErrorSource, setLoadErrorSource] = useState<"first" | "more" | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [closeStatusById, setCloseStatusById] = useState<Record<string, ModerationReportStatus>>({});
  const [noteById, setNoteById] = useState<Record<string, string>>({});
  // A real 409 report_conflict means another admin already moved this report
  // OUT of the status being viewed, so the reload that follows can never
  // find it there again — the row itself is gone, legitimately. The
  // disclosure that a conflict happened must therefore live at the PAGE
  // level, outside the row list and outside the loading/error branches that
  // replace the whole card, or the reload reads as a silent success
  // (invariant 22). It is cleared on the next explicit user action (a tab
  // switch, a Retry click, or starting another close) — never by the
  // automatic reload the conflict itself triggers.
  const [conflictNotice, setConflictNotice] = useState<{ reportId: string; message: string } | null>(null);

  const loadFirstPage = useCallback((forStatus: ModerationReportStatus) => {
    setLoading(true);
    setLoadError(null);
    setLoadErrorSource(null);
    adminGet<ReportsResponse>(listPath(forStatus, null))
      .then((payload) => {
        setReports(payload.reports);
        setNextCursor(payload.nextCursor);
        setLoading(false);
      })
      .catch((err: unknown) => {
        // A failed load must show the error with Retry — never the previous
        // status's rows or the empty-queue state. The render branch is
        // `loading ? … : loadError && source === "first" ? <ErrorAlert> : …`,
        // so while `loading` is true nothing reads `reports`/`nextCursor` at
        // all, and once this catch sets `loadError`, the error branch is
        // checked BEFORE the row list — it wins regardless of what `reports`
        // and `nextCursor` still hold from the previous status or from
        // before a 409-conflict reload (invariant 21, invariant 22). There is
        // therefore nothing for an early clear of those two to protect: it
        // was removed after round 2's tester proved it unpinned.
        setLoadError(errorMessage(err, "Unable to load moderation reports."));
        setLoadErrorSource("first");
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    loadFirstPage(status);
  }, [status, loadFirstPage]);

  const loadMore = () => {
    if (!nextCursor || loadingMore) return;
    setConflictNotice(null);
    setLoadingMore(true);
    setLoadError(null);
    setLoadErrorSource(null);
    adminGet<ReportsResponse>(listPath(status, nextCursor))
      .then((payload) => {
        setReports((prev) => [...prev, ...payload.reports]);
        setNextCursor(payload.nextCursor);
        setLoadingMore(false);
      })
      .catch((err: unknown) => {
        // Keep the already-loaded rows; surface the failure without discarding them.
        setLoadError(errorMessage(err, "Unable to load more moderation reports."));
        setLoadErrorSource("more");
        setLoadingMore(false);
      });
  };

  const closeReport = async (reportId: string) => {
    const nextStatus = closeStatusById[reportId] ?? "reviewed";
    const note = noteById[reportId]?.trim() || undefined;
    setClosingId(reportId);
    // Starting a new close attempt is itself a user action: drop any
    // stale conflict notice from a previous attempt.
    setConflictNotice(null);
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next[reportId];
      return next;
    });
    try {
      await adminPatch<{ report: ModerationReportItem }>(`/moderation/reports/${reportId}`, {
        status: nextStatus,
        note,
      });
      // The row leaves the list ONLY after the PATCH answers 200 — never
      // optimistically (invariant 22, target J).
      setReports((prev) => prev.filter((report) => report.reportId !== reportId));
    } catch (err) {
      if (err instanceof BookClientError && err.code === "report_conflict") {
        // The row may legitimately vanish from the reload below (it moved
        // out of this status), so the disclosure lives in page-level state,
        // not in `rowErrors`, which only renders for a row still on screen.
        setConflictNotice({
          reportId,
          message: "Another admin changed this report. Reloading the list…",
        });
        loadFirstPage(status);
      } else {
        setRowErrors((prev) => ({
          ...prev,
          [reportId]: errorMessage(err, "Unable to close this report."),
        }));
      }
    } finally {
      setClosingId(null);
    }
  };

  const overdueCount = countOverdue(reports);
  const summary = queueSummaryText({
    visibleCount: reports.length,
    overdueCount,
    hasMore: nextCursor !== null,
  });

  return (
    <div>
      <PageHeader
        title="Moderation reports"
        description="Filed by users. Target response time: 24 hours from filing."
      />

      <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Report status">
        {MODERATION_REPORT_STATUS_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={status === tab}
            onClick={() => {
              // Switching tabs is a fresh user action: a conflict notice
              // from a different status's close attempt no longer applies.
              setConflictNotice(null);
              setStatus(tab);
            }}
            className={[
              "rounded-xl px-3.5 py-1.5 text-sm font-semibold transition",
              status === tab
                ? "bg-(--cf-accent)/15 text-(--cf-accent)"
                : "border border-(--cf-border) text-(--cf-text-2) hover:bg-(--cf-surface-muted)",
            ].join(" ")}
          >
            {statusLabel(tab)}
          </button>
        ))}
      </div>

      <AdminCard>
        {conflictNotice ? (
          // Rendered UNCONDITIONALLY, above the loading/error/list branches
          // below, so neither the "Loading reports…" state nor the reload it
          // triggers can make this disappear along with the row it was
          // about (invariant 22). Retrying a load is itself a user action
          // that dismisses it (the ErrorAlert `onRetry` handlers below).
          <p
            role="status"
            className="mb-3 rounded-xl border border-(--cf-border) bg-(--cf-surface-muted) px-3 py-2 text-cf-label-sm text-(--cf-text-2)"
          >
            {conflictNotice.message}
          </p>
        ) : null}
        {loading ? (
          <p className="text-cf-label text-(--cf-text-3)">Loading reports…</p>
        ) : loadError && loadErrorSource === "first" ? (
          // The first-page load for THIS status failed: nothing about this
          // status is known, so this is the only thing shown — never a stale
          // total, a stale overdue count or the empty-queue state (invariant
          // 21, "unknown is not empty"). Retry re-issues the SAME failed
          // first-page load, never a load-more call with a stale cursor.
          <ErrorAlert
            error={loadError}
            onRetry={() => {
              setConflictNotice(null);
              loadFirstPage(status);
            }}
          />
        ) : reports.length === 0 && nextCursor === null ? (
          <EmptyState
            icon={Flag}
            title={`No ${statusLabel(status).toLowerCase()} reports`}
            description={
              status === "received"
                ? "New reports will appear here as they're filed."
                : `No reports currently have status "${statusLabel(status)}".`
            }
          />
        ) : (
          <div className="space-y-3">
            <p className="text-cf-label-sm text-(--cf-text-3)">{summary}</p>
            {loadError && loadErrorSource === "more" ? (
              <ErrorAlert error={loadError} onRetry={loadMore} />
            ) : null}

            {reports.map((report) => {
              const overdue = isReportOverdue(report);
              const closed = report.status !== "received";
              const closing = closingId === report.reportId;
              const rowError = rowErrors[report.reportId];
              return (
                <article
                  key={report.reportId}
                  className="rounded-2xl border border-(--cf-border) bg-(--cf-surface) p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-semibold text-(--cf-text-1)">{report.reason}</p>
                        {overdue ? (
                          <span className="rounded-full border border-(--cf-danger-border) bg-(--cf-danger-soft) px-2 py-0.5 text-cf-caption font-semibold uppercase tracking-wide text-(--cf-danger-text)">
                            Overdue
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-cf-caption text-(--cf-text-3)">
                        {report.contentType ?? "unspecified surface"} · filed {formatDateTime(report.createdAt)} ·{" "}
                        {reportAgeText(report.createdAt)}
                      </p>
                    </div>
                  </div>

                  <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1.5 text-cf-label-sm sm:grid-cols-2">
                    <div>
                      <dt className="text-(--cf-text-3)">Report ID</dt>
                      <dd className="break-all text-(--cf-text-1)">{report.reportId}</dd>
                    </div>
                    <div>
                      <dt className="text-(--cf-text-3)">Content ID</dt>
                      <dd className="break-all text-(--cf-text-1)">{report.contentId ?? "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-(--cf-text-3)">Target user</dt>
                      <dd className="break-all text-(--cf-text-1)">{report.targetUserId ?? "—"}</dd>
                    </div>
                    <div>
                      <dt className="text-(--cf-text-3)">Reporter</dt>
                      <dd className="break-all text-(--cf-text-1)">{report.reporterUserId}</dd>
                    </div>
                  </dl>

                  {report.details ? (
                    <p className="mt-2 whitespace-pre-wrap text-cf-label-sm text-(--cf-text-2)">
                      {report.details}
                    </p>
                  ) : null}

                  {closed ? (
                    <div className="mt-3 rounded-xl border border-(--cf-border) bg-(--cf-surface-muted) px-3 py-2 text-cf-caption text-(--cf-text-3)">
                      Reviewed by {report.reviewedBy ?? "—"}
                      {report.reviewedAt ? ` on ${formatDateTime(report.reviewedAt)}` : ""}
                      {report.reviewNote ? ` — "${report.reviewNote}"` : ""}
                    </div>
                  ) : (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <select
                        aria-label={`Close report ${report.reportId} as`}
                        value={closeStatusById[report.reportId] ?? "reviewed"}
                        onChange={(event) =>
                          setCloseStatusById((prev) => ({
                            ...prev,
                            [report.reportId]: event.target.value as ModerationReportStatus,
                          }))
                        }
                        className="cf-input rounded-lg px-2.5 py-1.5 text-sm"
                      >
                        {CLOSING_STATUSES.map((option) => (
                          <option key={option} value={option}>
                            {statusLabel(option)}
                          </option>
                        ))}
                      </select>
                      <input
                        type="text"
                        placeholder="Optional note"
                        maxLength={REVIEW_NOTE_MAX_LENGTH}
                        value={noteById[report.reportId] ?? ""}
                        onChange={(event) =>
                          setNoteById((prev) => ({ ...prev, [report.reportId]: event.target.value }))
                        }
                        className="cf-input min-w-[10rem] flex-1 rounded-lg px-2.5 py-1.5 text-sm"
                      />
                      <button
                        type="button"
                        disabled={closing}
                        onClick={() => void closeReport(report.reportId)}
                        className={[
                          "rounded-lg px-3 py-1.5 text-sm font-semibold transition",
                          closing
                            ? "cursor-not-allowed border border-(--cf-border) bg-(--cf-surface-muted) text-(--cf-text-soft)"
                            : "border border-(--cf-accent) bg-(--cf-accent)/10 text-(--cf-accent) hover:opacity-90",
                        ].join(" ")}
                      >
                        {closing ? "Closing…" : "Close"}
                      </button>
                    </div>
                  )}

                  {rowError ? (
                    <p role="alert" className="mt-2 text-cf-caption text-(--cf-danger-text)">
                      {rowError}
                    </p>
                  ) : null}
                </article>
              );
            })}

            {nextCursor ? (
              <div className="pt-1">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={loadMore}
                  className="rounded-xl border border-(--cf-border) px-4 py-2 text-sm font-semibold text-(--cf-text-2) transition hover:bg-(--cf-surface-muted) disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {loadingMore ? "Loading…" : "Load more"}
                </button>
              </div>
            ) : null}
          </div>
        )}
      </AdminCard>
    </div>
  );
}
