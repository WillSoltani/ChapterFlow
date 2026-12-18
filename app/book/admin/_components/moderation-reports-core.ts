/**
 * moderation-reports-core.ts — pure helpers for the `/book/admin/reports`
 * queue page (CR1-ungated-branch-review-05): overdue calculation, status
 * labels, and an honest summary of what is/isn't known while more pages
 * remain unloaded. No fetch, no DOM, no React — unit-tested directly.
 */

export type ModerationReportStatus = "received" | "reviewed" | "dismissed" | "actioned";

/** The four statuses the page's tabs cycle through, in the order they're shown. */
export const MODERATION_REPORT_STATUS_TABS: readonly ModerationReportStatus[] = [
  "received",
  "reviewed",
  "dismissed",
  "actioned",
];

export const MODERATION_REPORT_STATUS_LABELS: Readonly<Record<ModerationReportStatus, string>> = {
  received: "Received",
  reviewed: "Reviewed",
  dismissed: "Dismissed",
  actioned: "Actioned",
};

export function statusLabel(status: ModerationReportStatus): string {
  return MODERATION_REPORT_STATUS_LABELS[status];
}

const OVERDUE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A `received` report older than 24 hours is overdue. Every closed status
 * (`reviewed`/`dismissed`/`actioned`) is never overdue — it has already been
 * acted on, however late (target G).
 *
 * Returns `null` when a `received` report's `createdAt` does not parse: its age
 * is unknown, and unknown is not "not overdue" (V0-09 B). Callers that only
 * need a flag may treat `null` as falsy (the Overdue badge stays hidden and
 * {@link reportAgeText} shows "unknown age"); they must not read it as `false`.
 */
export function isReportOverdue(
  report: { status: ModerationReportStatus; createdAt: string },
  now: Date | number = Date.now(),
): boolean | null {
  if (report.status !== "received") return false;
  const nowMs = typeof now === "number" ? now : now.getTime();
  const createdAtMs = Date.parse(report.createdAt);
  if (!Number.isFinite(createdAtMs)) return null;
  return nowMs - createdAtMs > OVERDUE_WINDOW_MS;
}

/**
 * What a page of reports says about the 24-hour target: how many are KNOWN to
 * be overdue and how many have an age that could not be read. A row in neither
 * count is definitely not overdue.
 */
export type OverdueTally = { readonly overdue: number; readonly unknown: number };

/**
 * Tallies the loaded reports. A `received` report whose `createdAt` does not
 * parse is counted under `unknown`, never silently dropped: dropping it is how
 * a summary line comes to read "none overdue" while a row shows "unknown age"
 * (V0-09 B, unknown is not empty).
 */
export function countOverdue(
  reports: ReadonlyArray<{ status: ModerationReportStatus; createdAt: string }>,
  now: Date | number = Date.now(),
): OverdueTally {
  let overdue = 0;
  let unknown = 0;
  for (const report of reports) {
    const state = isReportOverdue(report, now);
    if (state === true) overdue += 1;
    else if (state === null) unknown += 1;
  }
  return { overdue, unknown };
}

/**
 * A one-line, honest summary of the currently loaded page. Deliberately never
 * states a total while more rows remain unloaded (`hasMore`), and never
 * claims "none overdue" for rows it has not seen yet or whose age it could not
 * read: unknown is not empty (targets G/H, invariant 21, V0-09 B).
 *
 * `overdueCount` is a bare count of known-overdue rows, or the
 * {@link OverdueTally} from {@link countOverdue}, which also carries the rows
 * whose age is unknown.
 */
export function queueSummaryText(params: {
  visibleCount: number;
  overdueCount: number | OverdueTally;
  hasMore: boolean;
}): string {
  const { visibleCount, hasMore } = params;
  const overdue = typeof params.overdueCount === "number" ? params.overdueCount : params.overdueCount.overdue;
  const unknown = typeof params.overdueCount === "number" ? 0 : params.overdueCount.unknown;

  const countPart = hasMore ? `${visibleCount}+ reports loaded` : `${visibleCount} reports`;

  const parts: string[] = [];
  if (overdue > 0) {
    // A positive count is a floor, never an overclaim, whether or not more
    // pages remain: at least this many are overdue.
    parts.push(`${overdue} overdue`);
  }
  if (unknown > 0) {
    // A row whose filing time cannot be read is neither overdue nor not
    // overdue, so the line must say so rather than count it as fine.
    parts.push(
      `overdue status unknown for ${unknown} ${unknown === 1 ? "report" : "reports"} with an unreadable filing time`,
    );
  }
  if (hasMore) {
    // Zero overdue AMONG WHAT'S LOADED does not mean nothing is overdue:
    // reports still unloaded are unknown, not empty.
    if (overdue === 0 && unknown === 0) parts.push("overdue status unknown for reports not yet loaded");
  } else if (overdue === 0 && unknown === 0) {
    parts.push("none overdue");
  }

  const tail = hasMore ? " More reports are not loaded." : "";
  return `${countPart} (${parts.join("; ")}).${tail}`;
}

/**
 * A short "how long ago" label for a report's `createdAt`, so a moderator can
 * read the 24-hour target without doing timestamp math (invariant 20). Clamps
 * a future `createdAt` (clock skew) to zero rather than reading negative, and
 * never throws on an unparseable timestamp.
 */
export function reportAgeText(createdAt: string, now: Date | number = Date.now()): string {
  const nowMs = typeof now === "number" ? now : now.getTime();
  const createdAtMs = Date.parse(createdAt);
  if (!Number.isFinite(createdAtMs)) return "unknown age";
  const deltaMs = Math.max(0, nowMs - createdAtMs);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Admin nav entries the reachability check reads (see `AdminShell.tsx`'s exported list). */
export type AdminNavEntry = { href: string; label: string };

/** True when the admin nav includes an entry linking to the reports page (target K). */
export function navLinksToReports(nav: ReadonlyArray<AdminNavEntry>): boolean {
  return nav.some((item) => item.href === "/book/admin/reports");
}
