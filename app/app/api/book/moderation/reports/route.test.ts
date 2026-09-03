/**
 * `POST /book/moderation/reports` seams.
 *
 * Red-team targets (e) duplicate-report suppression under one Idempotency-Key
 * and (f) the daily rate limit's 429 `rate_limited` envelope.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  InMemoryIdempotencyStore,
  IDEMPOTENCY_HEADER,
  runIdempotent,
} from "@/app/app/api/book/_lib/idempotency-core";
import { DAILY_REPORT_LIMIT, REPORT_DETAILS_MAX_LENGTH } from "@/app/app/api/book/_lib/safety-core";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "reporter-1", email: "reporter@test" });

/** Counts per (userPk, counterSk), driving the REAL limit semantics. */
let dailyCounts = new Map<string, number>();
let reportSeq = 0;

const enforceDailyUserLimit = makeSpy(
  async (params: { userPk: string; counterSk: string; limit: number; resource?: string }) => {
    const key = `${params.userPk}|${params.counterSk}`;
    const next = (dailyCounts.get(key) ?? 0) + 1;
    if (next > params.limit) {
      throw new BookApiError(
        429,
        "rate_limited",
        `Daily limit reached for ${params.resource ?? "requests"} (${params.limit}/day). Try again tomorrow.`,
      );
    }
    dailyCounts.set(key, next);
  },
);

const createModerationReport = makeSpy(
  async (_table: string, input: Record<string, unknown>) => {
    reportSeq += 1;
    return { ...input, reportId: `report-${reportSeq}`, status: "received" as const };
  },
);

let idempotencyStore = new InMemoryIdempotencyStore();

/**
 * http.ts is stubbed by REFERENCE and filled in below with the REAL module,
 * overriding only `enforceDailyUserLimit` — the one export that talks to
 * DynamoDB. Everything the assertions depend on (the error envelope, the
 * BookApiError → status mapping, requireBodyObject) is therefore the shipped
 * code, so a 429/400 asserted here is the envelope production emits.
 */
const httpStub: Record<string, unknown> = {};

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/moderation-repo": { createModerationReport },
  "@/app/app/api/book/_lib/idempotency-repo": {
    createDynamoIdempotencyStore: () => idempotencyStore,
  },
  "@/app/app/api/book/_lib/idempotency-core": { IDEMPOTENCY_HEADER, runIdempotent },
  "@/app/app/api/book/_lib/http": httpStub,
});

let POST: typeof import("./route").POST;

before(async () => {
  // Loaded through a RELATIVE specifier so the alias stub above does not
  // intercept this one import and hand back the (still empty) stub object.
  const realHttp = await import("../../_lib/http");
  Object.assign(httpStub, realHttp, { enforceDailyUserLimit });
  ({ POST } = await import("./route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  dailyCounts = new Map();
  reportSeq = 0;
  idempotencyStore = new InMemoryIdempotencyStore();
  enforceDailyUserLimit.calls.length = 0;
  createModerationReport.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function reportRequest(body: unknown, idempotencyKey?: string): Request {
  return new Request("https://app.chapterflow.ca/app/api/book/moderation/reports", {
    method: "POST",
    headers: {
      authorization: `Bearer ${FAKE_JWT}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
}

const VALID_BODY = {
  targetUserId: "target-1",
  contentId: null,
  contentType: "reading_pair",
  reason: "harassment",
  details: "repeated unwanted messages",
};

async function errorEnvelope(response: Response): Promise<{ code?: string; message?: string }> {
  const payload = (await response.json()) as { error?: { code?: string; message?: string } };
  return payload.error ?? {};
}

test("a valid report is filed and answered 201 { reportId, status: 'received' }", async () => {
  const response = await POST(reportRequest(VALID_BODY));
  assert.equal(response.status, 201);
  const payload = (await response.json()) as { reportId?: string; status?: string };
  assert.equal(payload.status, "received");
  assert.equal(typeof payload.reportId, "string");
  assert.ok((payload.reportId ?? "").length > 0);
  assert.equal(guards.requireActiveBookUser.calls.length, 1);
});

test("the parsed body and the reporter's sub both reach the repo", async () => {
  await POST(reportRequest(VALID_BODY));
  const [table, input] = createModerationReport.calls[0] as [string, Record<string, unknown>];
  assert.equal(table, "book-table-test");
  assert.equal(input.reporterUserId, "reporter-1");
  assert.equal(input.targetUserId, "target-1");
  assert.equal(input.contentType, "reading_pair");
  assert.equal(input.reason, "harassment");
  assert.equal(input.details, "repeated unwanted messages");
});

test("RED-TEAM (e): the same Idempotency-Key files ONE report and replays its id", async () => {
  const first = await POST(reportRequest(VALID_BODY, "mutation-xyz"));
  const second = await POST(reportRequest(VALID_BODY, "mutation-xyz"));

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(
    await second.json(),
    await first.clone().json(),
    "a retry must replay the first outcome verbatim",
  );
  assert.equal(createModerationReport.calls.length, 1, "no second report may be filed");
  assert.equal(
    enforceDailyUserLimit.calls.length,
    1,
    "a replayed retry must not consume a second unit of the daily quota",
  );
});

test("two DIFFERENT keys file two distinct reports", async () => {
  const first = await POST(reportRequest(VALID_BODY, "mutation-1"));
  const second = await POST(reportRequest(VALID_BODY, "mutation-2"));
  const a = (await first.json()) as { reportId?: string };
  const b = (await second.json()) as { reportId?: string };
  assert.notEqual(a.reportId, b.reportId);
  assert.equal(createModerationReport.calls.length, 2);
});

test("RED-TEAM (f): exceeding the daily cap returns 429 rate_limited and files nothing", async () => {
  for (let i = 0; i < DAILY_REPORT_LIMIT; i += 1) {
    const ok = await POST(reportRequest(VALID_BODY, `mutation-${i}`));
    assert.equal(ok.status, 201, `report ${i + 1} of the cap must succeed`);
  }
  assert.equal(createModerationReport.calls.length, DAILY_REPORT_LIMIT);

  const overflow = await POST(reportRequest(VALID_BODY, "mutation-overflow"));
  assert.equal(overflow.status, 429);
  const envelope = await errorEnvelope(overflow);
  assert.equal(envelope.code, "rate_limited");
  assert.match(String(envelope.message), new RegExp(String(DAILY_REPORT_LIMIT)));
  assert.equal(
    createModerationReport.calls.length,
    DAILY_REPORT_LIMIT,
    "a rate-limited request must not reach the repo",
  );
});

test("the limiter is scoped to the reporter's own daily counter", async () => {
  await POST(reportRequest(VALID_BODY));
  const params = enforceDailyUserLimit.calls[0]?.[0] as Record<string, unknown>;
  assert.equal(params.limit, DAILY_REPORT_LIMIT);
  assert.equal(params.entity, "BOOK_MODERATION_REPORT_COUNT");
  assert.match(String(params.userPk), /reporter-1/);
  assert.match(String(params.counterSk), /^REPORT_LIMIT#\d{4}-\d{2}-\d{2}$/);
});

test("a report naming nobody is 400 and never reaches the repo or the quota", async () => {
  const response = await POST(
    reportRequest({ targetUserId: null, contentId: null, reason: "spam" }),
  );
  assert.equal(response.status, 400);
  assert.equal((await errorEnvelope(response)).code, "invalid_input");
  assert.equal(createModerationReport.calls.length, 0);
  assert.equal(enforceDailyUserLimit.calls.length, 0, "an invalid report must not cost quota");
});

test("a self-target and an over-long details field are both 400", async () => {
  const selfTarget = await POST(reportRequest({ targetUserId: "reporter-1", reason: "spam" }));
  assert.equal(selfTarget.status, 400);
  assert.equal((await errorEnvelope(selfTarget)).code, "invalid_input");

  const longDetails = await POST(
    reportRequest({
      targetUserId: "target-1",
      reason: "spam",
      details: "d".repeat(REPORT_DETAILS_MAX_LENGTH + 1),
    }),
  );
  assert.equal(longDetails.status, 400);
  assert.equal((await errorEnvelope(longDetails)).code, "invalid_input");
  assert.equal(createModerationReport.calls.length, 0);
});

test("the auth guard error maps to the route envelope and files nothing", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await POST(reportRequest(VALID_BODY));
  assert.equal(response.status, 403);
  assert.equal((await errorEnvelope(response)).code, "account_inactive");
  assert.equal(createModerationReport.calls.length, 0);
});
