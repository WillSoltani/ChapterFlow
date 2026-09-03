/**
 * moderation-repo.ts — round-2 fixes M1 (TTL anchoring) and M3 (same-status
 * conflict mapping), driven against a fake DynamoDB doc client (real
 * TransactWriteCommand/GetCommand, no server-only, no live AWS).
 *
 * RED-TEAM TARGETS this file pins:
 *  - M1: `reportTtl()` reading `Date.now()` at call time instead of the
 *    report's own `createdAt` — a report actioned long after filing would get
 *    a FRESH 365-day window instead of preserving the one it was filed with.
 *  - M3: the same-status short-circuit's TransactWriteCommand running OUTSIDE
 *    the try/catch that maps a cancelled/conditional-check failure to 409
 *    `report_conflict` — reverting that would surface a raw, unmapped error
 *    (or an uncaught throw) instead of the documented conflict response.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import {
  moderationReportLookupPk,
  moderationReportLookupSk,
  moderationReportQueuePk,
  moderationReportQueueSk,
  RETENTION_DAYS_MODERATION_REPORT,
  ttlEpochSeconds,
} from "./keys";
import { BookApiError } from "./errors";

const requireCjs = createRequire(import.meta.url);
const Module = requireCjs("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = Module._load;

// ── Fake ddbDoc ──────────────────────────────────────────────────────────────
//
// Deliberately minimal: these tests are about TTL VALUES and ERROR MAPPING,
// not transactional correctness (unchanged, untouched logic other tests don't
// need re-proving here). GetCommand reads the store; TransactWriteCommand
// applies every Put/Delete unconditionally UNLESS `nextTransactError` is
// armed, in which case it throws that error once (then disarms) so a test can
// force the exact AWS-shaped failure the try/catch must map.

type FakeItem = Record<string, unknown>;
type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

const store = new Map<string, FakeItem>();
let nextTransactError: Error | null = null;

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function key(pk: string, sk: string): string {
  return `${pk}|${sk}`;
}

const fakeDdb = {
  async send(cmd: FakeCommand) {
    switch (cmd.constructor.name) {
      case "GetCommand": {
        const k = cmd.input.Key as { PK: string; SK: string };
        return { Item: clone(store.get(key(k.PK, k.SK))) };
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
            store.set(key(item.PK as string, item.SK as string), clone(item));
          } else if (it.Delete) {
            store.delete(key(it.Delete.Key.PK, it.Delete.Key.SK));
          }
        }
        return {};
      }
      default:
        throw new Error(`moderation-repo.test.ts fake ddb: unsupported command ${cmd.constructor.name}`);
    }
  },
};

Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "server-only") return {};
  if (request === "@/app/app/api/_lib/aws") {
    // moderation-repo.ts imports ONLY `ddbDoc` from this module.
    return { ddbDoc: fakeDdb };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let setModerationReportStatus: typeof import("./moderation-repo").setModerationReportStatus;

before(async () => {
  ({ setModerationReportStatus } = await import("./moderation-repo"));
});

after(() => {
  Module._load = originalLoad;
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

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
    key(moderationReportQueuePk(report.status), moderationReportQueueSk(report.createdAt, report.reportId)),
    {
      PK: moderationReportQueuePk(report.status),
      SK: moderationReportQueueSk(report.createdAt, report.reportId),
      entity: "BOOK_MODERATION_REPORT",
      ...report,
      ttl: ORIGINAL_TTL,
    },
  );
  store.set(key(moderationReportLookupPk(report.reportId), moderationReportLookupSk()), {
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

function readQueueRow(status: SeededReport["status"], createdAt: string, reportId: string): FakeItem | undefined {
  return store.get(key(moderationReportQueuePk(status), moderationReportQueueSk(createdAt, reportId)));
}

function readLookupRow(reportId: string): FakeItem | undefined {
  return store.get(key(moderationReportLookupPk(reportId), moderationReportLookupSk()));
}

beforeEach(() => {
  store.clear();
  nextTransactError = null;
});

// ─── M1 — TTL anchored to createdAt, preserved across a transition ──────────

test("M1: a status MOVE preserves the original TTL exactly (anchored to createdAt, not to the transition time)", async () => {
  seedReport({ status: "received" });

  await setModerationReportStatus(TABLE, REPORT_ID, "actioned", "admin-1", "handled");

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

  await setModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null);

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
  const result = await setModerationReportStatus(TABLE, REPORT_ID, "dismissed", "admin-9", "no action needed");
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
    () => setModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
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
    () => setModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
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
    () => setModerationReportStatus(TABLE, REPORT_ID, "actioned", "admin-1", null),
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
    () => setModerationReportStatus(TABLE, REPORT_ID, "received", "admin-1", null),
    (err: unknown) => {
      assert.ok(!(err instanceof BookApiError), "a non-conflict failure must propagate as-is, not as a 409");
      assert.equal((err as Error).message, "dynamo unavailable");
      return true;
    },
  );
});
