/**
 * ModerationReportsClient.test.tsx — RTL tests for `/book/admin/reports`
 * (CR1-ungated-branch-review-05). Pattern: `tests/_lib/dom.ts` + a `fetch`
 * stub, as `components/website/BookRequestForm.test.tsx` uses.
 */
import "../../../../tests/_lib/dom";

import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { installRouteHarness } from "@/tests/_lib/route-harness";
import { navLinksToReports } from "@/app/book/admin/_components/moderation-reports-core";

const originalFetch = globalThis.fetch;
const originalSelf = Object.getOwnPropertyDescriptor(globalThis, "self");

Object.defineProperty(globalThis, "self", {
  configurable: true,
  writable: true,
  value: window,
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  globalThis.fetch = originalFetch;
});

after(() => {
  if (originalSelf) Object.defineProperty(globalThis, "self", originalSelf);
  else Reflect.deleteProperty(globalThis, "self");
});

// ─── RED-TEAM (K): reachability ────────────────────────────────────────────
// AdminShell.tsx renders with `next/navigation`'s `usePathname`, which this
// test never calls (only the exported nav DATA is read), but the module import
// still touches "next/navigation" / "next/link" at load time, so both are
// stubbed the way `components/landing/recall/RecallNav.test.tsx` does.

test("RED-TEAM (K): the admin navigation links /book/admin/reports", async () => {
  const harness = installRouteHarness({
    "next/navigation": { usePathname: () => "/book/admin" },
    "next/link": { default: () => null },
  });
  try {
    const { ADMIN_NAV_ITEMS } = await import("@/app/book/admin/_components/AdminShell");
    assert.equal(navLinksToReports(ADMIN_NAV_ITEMS), true);
  } finally {
    harness.restore();
  }
});

// ─── Fetch harness for the client component's own tests ───────────────────

type Handler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> | Response;
let handler: Handler = () => new Response("not stubbed", { status: 500 });

function envelope(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorBody(code: string, message = "error") {
  return { error: { code, message } };
}

const REPORT_A = {
  reportId: "report-a",
  reporterUserId: "reporter-1",
  targetUserId: "target-1",
  contentId: null,
  contentType: "reading_pair",
  reason: "harassment",
  details: "repeated messages",
  status: "received",
  createdAt: "2026-09-26T00:00:00.000Z",
  updatedAt: "2026-09-26T00:00:00.000Z",
  reviewedBy: null,
  reviewedAt: null,
  reviewNote: null,
};

let ModerationReportsClient: typeof import("./ModerationReportsClient").ModerationReportsClient;

before(async () => {
  ({ ModerationReportsClient } = await import("./ModerationReportsClient"));
});

function stubFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(input, init)) as typeof fetch;
}

// ─── RED-TEAM (I): unknown is not empty ────────────────────────────────────

test("RED-TEAM (I): a failed queue load shows the error with Retry, never the empty queue", async () => {
  const calls: Array<{ method?: string | undefined }> = [];
  handler = async (_input, init) => {
    calls.push({ method: init?.method });
    return envelope(500, errorBody("internal_error", "Something broke"));
  };
  stubFetch();

  render(<ModerationReportsClient />);

  await waitFor(() => {
    assert.match(screen.getByRole("alert").textContent ?? "", /Something broke/);
  });
  assert.equal(screen.queryByText(/No received reports/i), null, "must never show the empty state on a failed load");
  assert.ok(screen.getByRole("button", { name: /try again/i }));

  // Retry re-issues the load.
  handler = async () => envelope(200, { status: "received", reports: [], nextCursor: null });
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  await waitFor(() => {
    assert.match(screen.getByText(/No received reports/i).textContent ?? "", /No received reports/i);
  });
  assert.ok(calls.length >= 1);
});

// ─── RED-TEAM (J): close flow ───────────────────────────────────────────────

test("RED-TEAM (J): a report leaves the list only after the PATCH answers 200", async () => {
  let patchCalls = 0;
  // Hold the PATCH open so the test can observe the DOM WHILE it is still
  // in flight — an optimistic-removal implementation would already have
  // dropped the row by then, before any 200 was ever seen.
  let resolvePatch: ((value: Response) => void) | undefined;
  const patchGate = new Promise<Response>((resolve) => {
    resolvePatch = resolve;
  });
  handler = async (input, init) => {
    const url = String(input);
    if (init?.method === "PATCH") {
      patchCalls += 1;
      assert.match(url, /\/moderation\/reports\/report-a$/);
      const body = JSON.parse(String(init.body)) as { status: string; note?: string };
      assert.equal(body.status, "reviewed");
      return patchGate;
    }
    return envelope(200, { status: "received", reports: [REPORT_A], nextCursor: null });
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));

  const article = screen.getByText("report-a").closest("article");
  assert.ok(article);
  fireEvent.click(within(article as HTMLElement).getByRole("button", { name: /^close$/i }));

  await waitFor(() => assert.equal(patchCalls, 1));
  // The PATCH has been SENT but has not yet resolved: the row must still be
  // present. This is the assertion an optimistic-removal implementation fails.
  assert.ok(screen.getByText("report-a"), "the row must still be present while the PATCH is in flight");

  resolvePatch?.(envelope(200, { report: { ...REPORT_A, status: "reviewed", reviewedBy: "admin-1" } }));

  await waitFor(() => {
    assert.equal(screen.queryByText("report-a"), null, "the row must be gone only after the PATCH resolved 200");
  });
  assert.equal(patchCalls, 1);
});

test("invariant 22: a real 409 report_conflict discloses the conflict even though the reload legitimately no longer has the row", async () => {
  // A real 409 comes from the move branch of setModerationReportStatus: the
  // conditional Delete of the RECEIVED queue row fails because another admin
  // already moved the report out of `received`. So the reload that follows
  // can never return that row again under this status — modeling it as
  // still present (as an earlier version of this test did) is not something
  // the real backend can produce. The conflict must still be disclosed, or
  // this reads identically to a successful close.
  let getCalls = 0;
  handler = async (_input, init) => {
    if (init?.method === "PATCH") {
      return envelope(409, errorBody("report_conflict", "Another admin already changed this report."));
    }
    getCalls += 1;
    return envelope(200, {
      status: "received",
      reports: getCalls === 1 ? [REPORT_A] : [],
      nextCursor: null,
    });
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));

  const article = screen.getByText("report-a").closest("article");
  fireEvent.click(within(article as HTMLElement).getByRole("button", { name: /^close$/i }));

  // The row is genuinely gone once the reload completes...
  await waitFor(() => assert.equal(screen.queryByText("report-a"), null));
  // ...but the conflict notice survived the loading state the reload passed
  // through, and is still on screen once it lands — never scoped to a row
  // that no longer exists.
  assert.match(screen.getByText(/another admin/i).textContent ?? "", /another admin/i);
  assert.equal(screen.queryByText("report-a"), null);
  assert.ok(getCalls >= 2, "a conflict must trigger a reload GET");
});

test("invariant 22: the conflict notice clears on the next user action (switching tabs)", async () => {
  let getCalls = 0;
  handler = async (_input, init) => {
    if (init?.method === "PATCH") {
      return envelope(409, errorBody("report_conflict", "Another admin already changed this report."));
    }
    getCalls += 1;
    return envelope(200, {
      status: "received",
      reports: getCalls === 1 ? [REPORT_A] : [],
      nextCursor: null,
    });
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));

  const article = screen.getByText("report-a").closest("article");
  fireEvent.click(within(article as HTMLElement).getByRole("button", { name: /^close$/i }));
  await waitFor(() => assert.ok(screen.getByText(/another admin/i)));

  fireEvent.click(screen.getByRole("tab", { name: /reviewed/i }));
  await waitFor(() => assert.equal(screen.queryByText(/another admin/i), null));
});

test("an error other than report_conflict keeps the row and shows the error, without reloading it away", async () => {
  handler = async (input, init) => {
    if (init?.method === "PATCH") {
      return envelope(500, errorBody("internal_error", "Could not save."));
    }
    return envelope(200, { status: "received", reports: [REPORT_A], nextCursor: null });
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));

  const article = screen.getByText("report-a").closest("article");
  fireEvent.click(within(article as HTMLElement).getByRole("button", { name: /^close$/i }));

  await waitFor(() => {
    assert.match(screen.getByRole("alert").textContent ?? "", /Could not save/);
  });
  assert.ok(screen.getByText("report-a"), "the row is never removed on a non-2xx PATCH");
});

// ─── Honest paging (invariant 21) rendered through the component ──────────

test("with more pages the visible summary never claims a total or that nothing is overdue", async () => {
  handler = async () =>
    envelope(200, {
      status: "received",
      reports: [REPORT_A],
      nextCursor: "opaque-cursor-1",
    });
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));
  assert.ok(screen.getByRole("button", { name: /load more/i }));
  assert.equal(screen.queryByText(/^1 reports/), null, "must not state a bare total while more remain");
});

// ─── invariant 21 (reviewer round-1 IMPORTANT findings) ────────────────────

test("invariant 21: closing the last loaded row while nextCursor is non-null never shows the empty state", async () => {
  let patched = false;
  handler = async (_input, init) => {
    if (init?.method === "PATCH") {
      patched = true;
      return envelope(200, { report: { ...REPORT_A, status: "reviewed" } });
    }
    // Even after the close, the server still reports more pages of RECEIVED
    // reports exist beyond this one: nextCursor stays non-null.
    return envelope(200, {
      status: "received",
      reports: patched ? [] : [REPORT_A],
      nextCursor: "more-exist",
    });
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));
  assert.ok(screen.getByRole("button", { name: /load more/i }), "Load more must be visible before the close");

  const article = screen.getByText("report-a").closest("article");
  fireEvent.click(within(article as HTMLElement).getByRole("button", { name: /^close$/i }));
  await waitFor(() => assert.equal(screen.queryByText("report-a"), null));

  // The last VISIBLE row is gone, but the server said more pages exist
  // (nextCursor is still non-null): the page must never claim the queue is
  // empty (unknown is not empty), and the Load more control must stay usable.
  assert.equal(
    screen.queryByText(/No received reports/i),
    null,
    "must never render the empty state while nextCursor is non-null",
  );
  assert.match(
    screen.getByText(/not loaded/i).textContent ?? "",
    /not loaded/i,
    "must disclose that more reports are not loaded rather than imply the queue is empty",
  );
  assert.ok(
    screen.getByRole("button", { name: /load more/i }),
    "Load more must remain available so the admin can actually fetch the reports the server said exist",
  );
});

test("invariant 21: a failed tab-switch load never shows the previous tab's stale rows, and Retry reloads the failed status", async () => {
  const urls: string[] = [];
  let reviewedAttempts = 0;
  handler = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("status=received")) {
      return envelope(200, { status: "received", reports: [REPORT_A], nextCursor: null });
    }
    // status=reviewed: fails every time in this test, so Retry can be proven
    // to re-issue the SAME failed load rather than a load-more call.
    reviewedAttempts += 1;
    return envelope(500, errorBody("internal_error", "Reviewed load broke"));
  };
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-a")));

  fireEvent.click(screen.getByRole("tab", { name: /reviewed/i }));
  await waitFor(() => {
    assert.match(screen.getByRole("alert").textContent ?? "", /Reviewed load broke/);
  });

  assert.equal(screen.getByRole("tab", { selected: true }).textContent, "Reviewed");
  assert.equal(
    screen.queryByText("report-a"),
    null,
    "the previous (received) tab's row must not still render under the reviewed tab",
  );
  assert.equal(screen.queryByText(/No reviewed reports/i), null, "a failed load is not the empty state either");
  assert.equal(
    screen.queryByText(/\(.*overdue.*\)/i),
    null,
    "no total/overdue summary may render for a status whose load failed",
  );

  const attemptsBeforeRetry = reviewedAttempts;
  const urlsBeforeRetry = urls.length;
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  await waitFor(() => assert.ok(reviewedAttempts > attemptsBeforeRetry));

  // Retry must re-issue the failed FIRST-PAGE load for the reviewed status —
  // never a load-more call (which would carry a stale received-tab cursor).
  const issued = urls.slice(urlsBeforeRetry);
  assert.ok(issued.length >= 1);
  for (const issuedUrl of issued) {
    assert.match(issuedUrl, /status=reviewed/);
    assert.doesNotMatch(issuedUrl, /cursor=/);
  }
});

// ─── V0-09 B5: the production call site of the queue summary ───────────────

const UNKNOWN_AGE_SUMMARY = /overdue status unknown for 1 report with an unreadable filing time/;

test("V0-09 B5: the rendered summary names a received row whose filing time is unreadable, never 'none overdue'", async () => {
  handler = async () =>
    envelope(200, {
      status: "received",
      reports: [{ ...REPORT_A, reportId: "report-bad-time", createdAt: "not-a-date" }],
      nextCursor: null,
    });
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-bad-time")));

  const summary = screen.getByText(/^1 reports? \(/);
  assert.match(summary.textContent ?? "", UNKNOWN_AGE_SUMMARY);
  assert.doesNotMatch(summary.textContent ?? "", /none overdue/i);
});

test("V0-09 B5: a readable, not-overdue row next to an unreadable one does not turn the summary into 'none overdue'", async () => {
  handler = async () =>
    envelope(200, {
      status: "received",
      reports: [
        { ...REPORT_A, reportId: "report-fresh", createdAt: new Date().toISOString() },
        { ...REPORT_A, reportId: "report-bad-time", createdAt: "not-a-date" },
      ],
      nextCursor: null,
    });
  stubFetch();

  render(<ModerationReportsClient />);
  await waitFor(() => assert.ok(screen.getByText("report-bad-time")));
  assert.ok(screen.getByText("report-fresh"));

  const summary = screen.getByText(/^2 reports \(/);
  assert.match(summary.textContent ?? "", UNKNOWN_AGE_SUMMARY);
  assert.doesNotMatch(summary.textContent ?? "", /none overdue/i);
});
