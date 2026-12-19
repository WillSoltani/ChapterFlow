/**
 * `/book/admin/moderation/reports` seams — the human end of invariant 3.
 *
 * Red-team target (k): the admin guard on the list route. Reverting
 * `requireAdminUser` (to `requireActiveBookUser`, or to nothing) must fail a
 * named test here — a report names third parties, so a non-admin reading this
 * queue is a data leak, not a permissions nit.
 *
 * The trailing `describe(...)` block drives moderation-repo.ts's REAL
 * `setModerationReportStatus` (M1 TTL anchoring, M3 conflict mapping) against
 * a fake DynamoDB doc client — the route seam tests above use a MOCKED
 * moderation-repo and can't catch a regression in that logic. It installs its
 * own module-loader patch scoped to its own before/after so it never touches
 * the route-harness mocks used by the tests above.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  RETENTION_DAYS_MODERATION_REPORT,
  moderationReportLookupPk,
  moderationReportLookupSk,
  moderationReportQueuePk,
  moderationReportQueueSk,
  ttlEpochSeconds,
} from "@/app/app/api/book/_lib/keys";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "admin-1", email: "admin@test", groups: ["book-admins"] });

const listModerationReports = makeSpy(
  async (_table: string, status: string, opts: { limit: number; cursor?: string | null }) => ({
    reports: [
      {
        reportId: "report-1",
        reporterUserId: "reporter-1",
        targetUserId: "target-1",
        contentId: null,
        contentType: "public_profile",
        reason: "harassment",
        details: "…",
        status,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        reviewedBy: null,
        reviewedAt: null,
        reviewNote: null,
      },
    ],
    nextCursor: opts.cursor ? null : "cursor-2",
  }),
);

let setStatusError: BookApiError | null = null;
const setModerationReportStatus = makeSpy(
  async (
    _table: string,
    reportId: string,
    status: string,
    reviewedBy: string,
    reviewNote: string | null,
  ) => {
    if (setStatusError) throw setStatusError;
    return { reportId, status, reviewedBy, reviewNote };
  },
);

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/admin-auth": { requireAdminUser: guards.requireAdminUser },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/moderation-repo": {
    listModerationReports,
    setModerationReportStatus,
    MODERATION_REPORT_PAGE_SIZE_DEFAULT: 25,
    MODERATION_REPORT_PAGE_SIZE_MAX: 100,
  },
});

let GET: typeof import("./route").GET;
let PATCH: typeof import("./[reportId]/route").PATCH;

before(async () => {
  ({ GET } = await import("./route"));
  ({ PATCH } = await import("./[reportId]/route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  setStatusError = null;
  listModerationReports.calls.length = 0;
  setModerationReportStatus.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function listRequest(query = ""): Request {
  return new Request(`https://app.chapterflow.ca/app/api/book/admin/moderation/reports${query}`, {
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

function patchRequest(reportId: string, body: unknown): Promise<Response> {
  const req = new Request(
    `https://app.chapterflow.ca/app/api/book/admin/moderation/reports/${reportId}`,
    {
      method: "PATCH",
      headers: { authorization: `Bearer ${FAKE_JWT}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return PATCH(req, { params: Promise.resolve({ reportId }) }) as unknown as Promise<Response>;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const payload = (await response.json()) as { error?: { code?: string } };
  return payload.error?.code;
}

// ─── GET (the queue) ─────────────────────────────────────────────────────────

test("RED-TEAM (k): the list route invokes the ADMIN guard, not the plain user guard", async () => {
  const response = await GET(listRequest());
  assert.equal(response.status, 200);
  assert.equal(guards.requireAdminUser.calls.length, 1, "requireAdminUser must gate this route");
  assert.equal(
    guards.requireActiveBookUser.calls.length,
    0,
    "the plain active-user guard is NOT sufficient for a queue naming third parties",
  );
});

test("RED-TEAM (k): a non-admin's 403 is returned and no report is read", async () => {
  guards.setError(new BookApiError(403, "forbidden", "Admin access is required."));
  const response = await GET(listRequest());
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "forbidden");
  assert.equal(listModerationReports.calls.length, 0, "no queue read may happen for a non-admin");
});

test("the queue defaults to the `received` status", async () => {
  const response = await GET(listRequest());
  const payload = (await response.json()) as { status?: string; reports?: unknown[] };
  assert.equal(payload.status, "received");
  assert.equal(listModerationReports.calls[0]?.[1], "received");
  assert.equal(payload.reports?.length, 1);
});

test("an explicit status filter is honoured and an unknown one is 400", async () => {
  for (const status of ["received", "reviewed", "dismissed", "actioned"]) {
    const response = await GET(listRequest(`?status=${status}`));
    assert.equal(response.status, 200, status);
    assert.equal(listModerationReports.calls.at(-1)?.[1], status);
  }

  const bad = await GET(listRequest("?status=deleted"));
  assert.equal(bad.status, 400);
  assert.equal(await errorCode(bad), "invalid_status");
});

test("limit is clamped into range and the cursor round-trips", async () => {
  await GET(listRequest("?limit=1000"));
  assert.equal((listModerationReports.calls.at(-1)?.[2] as { limit: number }).limit, 100);

  await GET(listRequest("?limit=0"));
  assert.equal((listModerationReports.calls.at(-1)?.[2] as { limit: number }).limit, 1);

  await GET(listRequest("?limit=abc"));
  assert.equal((listModerationReports.calls.at(-1)?.[2] as { limit: number }).limit, 25);

  const paged = await GET(listRequest("?cursor=cursor-2"));
  assert.equal(
    (listModerationReports.calls.at(-1)?.[2] as { cursor?: string | null }).cursor,
    "cursor-2",
  );
  assert.equal(((await paged.json()) as { nextCursor?: string | null }).nextCursor, null);
});

test("M4: an over-long cursor is rejected BEFORE any repo read, with a clear code", async () => {
  const before = listModerationReports.calls.length;
  const response = await GET(listRequest(`?cursor=${"a".repeat(2001)}`));
  assert.equal(response.status, 400);
  assert.equal(await errorCode(response), "invalid_cursor");
  assert.equal(listModerationReports.calls.length, before, "no repo call may happen for a rejected cursor");
});

test("M4: a cursor with characters outside the base64url charset is rejected before any repo read", async () => {
  const before = listModerationReports.calls.length;
  for (const badCursor of ["not base64url!", "has/slash", "has+plus", "semi;colon"]) {
    const response = await GET(listRequest(`?cursor=${encodeURIComponent(badCursor)}`));
    assert.equal(response.status, 400, badCursor);
    assert.equal(await errorCode(response), "invalid_cursor", badCursor);
  }
  assert.equal(listModerationReports.calls.length, before);
});

test("M4: a well-formed cursor at exactly the length bound still round-trips", async () => {
  const cursor = "a".repeat(2000);
  const response = await GET(listRequest(`?cursor=${cursor}`));
  assert.equal(response.status, 200);
  assert.equal(
    (listModerationReports.calls.at(-1)?.[2] as { cursor?: string | null }).cursor,
    cursor,
  );
});

// ─── PATCH (closing a report) ────────────────────────────────────────────────

test("PATCH is admin-gated too and records the acting admin as the reviewer", async () => {
  const response = await patchRequest("report-1", { status: "actioned", note: "warned the user" });
  assert.equal(response.status, 200);
  assert.equal(guards.requireAdminUser.calls.length, 1);
  assert.deepEqual(setModerationReportStatus.calls[0], [
    "book-table-test",
    "report-1",
    "actioned",
    "admin-1",
    "warned the user",
  ]);
});

test("PATCH accepts every closing status and refuses re-opening to `received`", async () => {
  for (const status of ["reviewed", "dismissed", "actioned"]) {
    const response = await patchRequest("report-1", { status });
    assert.equal(response.status, 200, status);
  }

  const reopen = await patchRequest("report-1", { status: "received" });
  assert.equal(reopen.status, 400, "closing is one-way; re-opening would erase who closed it");
  assert.equal(await errorCode(reopen), "invalid_status");
});

test("PATCH rejects a non-admin before any write", async () => {
  guards.setError(new BookApiError(403, "forbidden", "Admin access is required."));
  const response = await patchRequest("report-1", { status: "dismissed" });
  assert.equal(response.status, 403);
  assert.equal(setModerationReportStatus.calls.length, 0);
});

test("a repo 404/409 surfaces with its own code and status", async () => {
  for (const error of [
    new BookApiError(404, "report_not_found", "No moderation report with that id."),
    new BookApiError(409, "report_conflict", "This report was updated by someone else."),
  ]) {
    setStatusError = error;
    const response = await patchRequest("report-1", { status: "dismissed" });
    assert.equal(response.status, error.status);
    assert.equal(await errorCode(response), error.code);
  }
});

test("M4: an over-long or bad-charset reportId is rejected BEFORE any repo write, with a clear code", async () => {
  const before = setModerationReportStatus.calls.length;

  const tooLong = await patchRequest("r".repeat(129), { status: "dismissed" });
  assert.equal(tooLong.status, 400);
  assert.equal(await errorCode(tooLong), "invalid_report_id");

  for (const badId of ["has/slash", "has space", "semi;colon", "has\nnewline"]) {
    const response = await patchRequest(encodeURIComponent(badId), { status: "dismissed" });
    assert.equal(response.status, 400, badId);
    assert.equal(await errorCode(response), "invalid_report_id", badId);
  }

  assert.equal(setModerationReportStatus.calls.length, before, "no repo write may happen for a rejected reportId");
});

test("M4: a reportId at exactly the length bound still reaches the repo", async () => {
  const id = "r".repeat(128);
  const response = await patchRequest(id, { status: "dismissed" });
  assert.equal(response.status, 200);
  assert.equal(setModerationReportStatus.calls.at(-1)?.[1], id);
});

test("PATCH validates the body: a missing status and an over-long note are 400", async () => {
  const missing = await patchRequest("report-1", {});
  assert.equal(missing.status, 400);

  const longNote = await patchRequest("report-1", {
    status: "dismissed",
    note: "n".repeat(1001),
  });
  assert.equal(longNote.status, 400);
  assert.equal(setModerationReportStatus.calls.length, 0);
});

// ─── moderation-repo.ts direct — M1 (TTL anchoring) and M3 (conflict mapping) ──
//
// Everything above this point exercises the ROUTE layer against a MOCKED
// moderation-repo (spies). That mock can't catch a regression in the real
// `setModerationReportStatus` — the TTL-anchoring math and the try/catch
// placement live entirely inside moderation-repo.ts itself. This describe
// therefore drives the REAL implementation against a fake DynamoDB doc client
// (real TransactWriteCommand/GetCommand shapes, no server-only, no live AWS),
// scoped in its own before/after so its module-loader patch brackets ONLY
// these tests and never touches the route-harness mocks above.
//
// RED-TEAM TARGETS this describe pins:
//  - M1: `reportTtl()` reading `Date.now()` at call time instead of the
//    report's own `createdAt` — a report actioned long after filing would get
//    a FRESH 365-day window instead of preserving the one it was filed with.
//  - M3: the same-status short-circuit's TransactWriteCommand running OUTSIDE
//    the try/catch that maps a cancelled/conditional-check failure to 409
//    `report_conflict` — reverting that would surface a raw, unmapped error
//    (or an uncaught throw) instead of the documented conflict response.
describe("moderation-repo.ts (real implementation, fake ddbDoc)", () => {
  const requireCjs = createRequire(import.meta.url);
  const Module = requireCjs("node:module") as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };

  type FakeItem = Record<string, unknown>;
  type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

  const store = new Map<string, FakeItem>();
  let nextTransactError: Error | null = null;
  let originalLoad: typeof Module._load;

  function clone<T>(value: T): T {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
  }

  function storeKey(pk: string, sk: string): string {
    return `${pk}|${sk}`;
  }

  const fakeDdb = {
    async send(cmd: FakeCommand) {
      switch (cmd.constructor.name) {
        case "GetCommand": {
          const k = cmd.input.Key as { PK: string; SK: string };
          return { Item: clone(store.get(storeKey(k.PK, k.SK))) };
        }
        case "TransactWriteCommand": {
          if (nextTransactError) {
            const err = nextTransactError;
            nextTransactError = null;
            throw err;
          }
          const items = cmd.input.TransactItems as Array<{
            Put?: { Item: FakeItem };
            Delete?: { Key: { PK: string; SK: string } };
          }>;
          for (const it of items) {
            if (it.Put) {
              const item = it.Put.Item;
              store.set(storeKey(item.PK as string, item.SK as string), clone(item));
            } else if (it.Delete) {
              store.delete(storeKey(it.Delete.Key.PK, it.Delete.Key.SK));
            }
          }
          return {};
        }
        default:
          throw new Error(
            `moderation-repo direct test: unsupported fake ddb command ${cmd.constructor.name}`,
          );
      }
    },
  };

  let realSetModerationReportStatus: typeof import("../../../_lib/moderation-repo").setModerationReportStatus;

  before(async () => {
    originalLoad = Module._load;
    Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === "server-only") return {};
      if (request === "@/app/app/api/_lib/aws") {
        // moderation-repo.ts imports ONLY `ddbDoc` from this module.
        return { ddbDoc: fakeDdb };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    ({ setModerationReportStatus: realSetModerationReportStatus } = await import(
      "../../../_lib/moderation-repo"
    ));
  });

  after(() => {
    Module._load = originalLoad;
  });

  const TABLE = "book-table-test";
  const REPORT_ID = "report-fixture-1";
  // Filed years before "now" (whenever the suite actually runs) — the buggy,
  // Date.now()-anchored TTL and the fixed, createdAt-anchored TTL are only
  // distinguishable if these two instants are far apart, which a fixed
  // historical date guarantees regardless of when this test runs.
  const FILED_AT = "2020-06-01T00:00:00.000Z";
  const ORIGINAL_TTL = ttlEpochSeconds(RETENTION_DAYS_MODERATION_REPORT, Date.parse(FILED_AT));

  type SeededReport = {
    reportId: string;
    reporterUserId: string;
    targetUserId: string | null;
    contentId: string | null;
    contentType: string | null;
    reason: string;
    details: string | null;
    status: "received" | "reviewed" | "dismissed" | "actioned";
    createdAt: string;
    updatedAt: string;
    reviewedBy: string | null;
    reviewedAt: string | null;
    reviewNote: string | null;
  };

  function seedReport(overrides: Partial<SeededReport> = {}): SeededReport {
    const report: SeededReport = {
      reportId: REPORT_ID,
      reporterUserId: "reporter-1",
      targetUserId: "target-1",
      contentId: null,
      contentType: "public_profile",
      reason: "harassment",
      details: null,
      status: "received",
      createdAt: FILED_AT,
      updatedAt: FILED_AT,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      ...overrides,
    };

    store.set(
      storeKey(
        moderationReportQueuePk(report.status),
        moderationReportQueueSk(report.createdAt, report.reportId),
      ),
      {
        PK: moderationReportQueuePk(report.status),
        SK: moderationReportQueueSk(report.createdAt, report.reportId),
        entity: "BOOK_MODERATION_REPORT",
        ...report,
        ttl: ORIGINAL_TTL,
      },
    );
    store.set(storeKey(moderationReportLookupPk(report.reportId), moderationReportLookupSk()), {
      PK: moderationReportLookupPk(report.reportId),
      SK: moderationReportLookupSk(),
      entity: "BOOK_MODERATION_REPORT_LOOKUP",
      reportId: report.reportId,
      status: report.status,
      createdAt: report.createdAt,
      ttl: ORIGINAL_TTL,
    });

    return report;
  }

  function readQueueRow(
    status: SeededReport["status"],
    createdAt: string,
    reportId: string,
  ): FakeItem | undefined {
    return store.get(storeKey(moderationReportQueuePk(status), moderationReportQueueSk(createdAt, reportId)));
  }

  function readLookupRow(reportId: string): FakeItem | undefined {
    return store.get(storeKey(moderationReportLookupPk(reportId), moderationReportLookupSk()));
  }

  beforeEach(() => {
    store.clear();
    nextTransactError = null;
  });

  // ─── M1 — TTL anchored to createdAt, preserved across a transition ──────────

  test("M1: a status MOVE preserves the original TTL exactly (anchored to createdAt, not to the transition time)", async () => {
    seedReport({ status: "received" });

    await realSetModerationReportStatus(TABLE, REPORT_ID, "actioned", "admin-1", "handled");

    const newQueueRow = readQueueRow("actioned", FILED_AT, REPORT_ID);
    assert.ok(newQueueRow, "the report must exist in the new status queue");
    assert.equal(
      newQueueRow!.ttl,
      ORIGINAL_TTL,
      "the ttl on the moved row must be EXACTLY the one it was filed with — a report actioned long " +
        "after filing must not get a fresh 365-day window from the moment of the transition",
    );

    const lookupRow = readLookupRow(REPORT_ID);
    assert.equal(lookupRow!.ttl, ORIGINAL_TTL, "the locator's ttl must match the report's exactly");

    // The old "received" queue row must be gone (moved, not duplicated).
    assert.equal(readQueueRow("received", FILED_AT, REPORT_ID), undefined);
  });

  test("M1: a same-status overwrite ALSO preserves the original TTL exactly", async () => {
    seedReport({ status: "received" });

    await realSetModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null);

    const row = readQueueRow("received", FILED_AT, REPORT_ID);
    assert.ok(row);
    assert.equal(
      row!.ttl,
      ORIGINAL_TTL,
      "a same-status overwrite (e.g. re-saving a note) must not re-stamp the ttl from Date.now() either",
    );
  });

  test("PIN (harness sanity): the moved report's reviewer fields are actually set", async () => {
    seedReport({ status: "received" });
    const result = await realSetModerationReportStatus(
      TABLE,
      REPORT_ID,
      "dismissed",
      "admin-9",
      "no action needed",
    );
    assert.equal(result.status, "dismissed");
    assert.equal(result.reviewedBy, "admin-9");
    assert.equal(result.reviewNote, "no action needed");
  });

  // ─── M3 — the same-status short-circuit is under the SAME conflict mapping ──

  test("M3: a conditional-check failure on the SAME-STATUS branch maps to 409 report_conflict", async () => {
    seedReport({ status: "received" });
    nextTransactError = Object.assign(new Error("ConditionalCheckFailedException"), {
      name: "ConditionalCheckFailedException",
    });

    await assert.rejects(
      () => realSetModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
      (err: unknown) => {
        assert.ok(err instanceof BookApiError, "must be mapped to a BookApiError, not the raw AWS error");
        assert.equal(err.status, 409);
        assert.equal(err.code, "report_conflict");
        return true;
      },
    );
  });

  test("M3: a TransactionCanceledException on the SAME-STATUS branch ALSO maps to 409 (not just ConditionalCheckFailed)", async () => {
    seedReport({ status: "received" });
    nextTransactError = Object.assign(new Error("TransactionCanceledException"), {
      name: "TransactionCanceledException",
    });

    await assert.rejects(
      () => realSetModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
      (err: unknown) => {
        assert.ok(err instanceof BookApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "report_conflict");
        return true;
      },
    );
  });

  test("M3 (unchanged behavior): a conditional-check failure on the MOVE branch still maps to 409 report_conflict", async () => {
    seedReport({ status: "received" });
    nextTransactError = Object.assign(new Error("ConditionalCheckFailedException"), {
      name: "ConditionalCheckFailedException",
    });

    await assert.rejects(
      () => realSetModerationReportStatus(TABLE, REPORT_ID, "actioned", "admin-1", null),
      (err: unknown) => {
        assert.ok(err instanceof BookApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "report_conflict");
        return true;
      },
    );
  });

  test("an UNRELATED error on the same-status branch is NOT swallowed into report_conflict", async () => {
    seedReport({ status: "received" });
    nextTransactError = new Error("dynamo unavailable");

    await assert.rejects(
      () => realSetModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
      (err: unknown) => {
        assert.ok(!(err instanceof BookApiError), "a non-conflict failure must propagate as-is, not as a 409");
        assert.equal((err as Error).message, "dynamo unavailable");
        return true;
      },
    );
  });
});
