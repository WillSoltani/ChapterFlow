// W8-BE-SHIP (T2, [IDEM]) — seam tests for POST /book/me/commitments.
//
// The route runs for real through tests/_lib/route-harness.ts. Its idempotency
// store is the real InMemoryIdempotencyStore from idempotency-core.ts (the
// Dynamo-backed factory is stubbed to return it), so the route's own
// runIdempotent wrapping decides whether a retried POST inserts again. The
// commitment repository is a set of spies; no DynamoDB client is reachable.
//
// The idempotency key is the shape the iOS client mints: PendingMutation.swift
// sends UUID().uuidString, a bare uppercase UUID.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryIdempotencyStore, IDEMPOTENCY_HEADER } from "@/app/app/api/book/_lib/idempotency-core";
import type { BookUserCommitmentItem } from "@/app/app/api/book/_lib/types";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const USER = "user-1";
const TABLE = "book-table-test";
const IOS_KEY = "6F1C2E9A-3B4D-4E5F-8A7B-1C2D3E4F5A6B";
const OTHER_IOS_KEY = "0A9B8C7D-6E5F-4A3B-9C2D-1E0F9A8B7C6D";

// ── Stubs ────────────────────────────────────────────────────────────────────

const guards = guardStub({ sub: USER, email: "user@test" });

const createCommitment = makeSpy(async (_tableName: string, item: BookUserCommitmentItem) => ({
  ...item,
  createdAt: "2026-12-16T00:00:00.000Z",
  updatedAt: "2026-12-16T00:00:00.000Z",
}));
const hasActiveCommitmentForChapter = makeSpy(
  async (_tableName: string, _userId: string, _bookId: string, _chapterNumber: number) => false,
);
const listCommitments = makeSpy(async () => {
  throw new Error("POST never lists commitments");
});
const analyticsTrackCommitment = makeSpy(async () => {});

let idempotencyStore = new InMemoryIdempotencyStore();

const stubs: Record<string, unknown> = {
  "@/app/app/api/book/_lib/account-guard": { requireActiveBookUser: guards.requireActiveBookUser },
  "@/app/app/api/book/_lib/env": {
    getBookTableName: async () => TABLE,
    // null: the fire-and-forget analytics branch returns before tracking.
    getBookAnalyticsTableName: async () => null,
  },
  "./env": { getBookTableName: async () => TABLE, getAppBaseUrl: async () => "http://localhost" },
  "@/app/app/api/_lib/aws": {
    ddbDoc: {
      send: async () => {
        throw new Error("commitments route tests reach no DynamoDB client");
      },
    },
  },
  "@/app/app/api/book/_lib/commitment-repo": {
    createCommitment,
    hasActiveCommitmentForChapter,
    listCommitments,
  },
  "@/app/app/api/book/_lib/analytics-repo": { analyticsTrackCommitment },
  "@/app/app/api/book/_lib/idempotency-repo": { createDynamoIdempotencyStore: () => idempotencyStore },
};

const harness = installRouteHarness(stubs);

let POST: (req: Request) => Promise<Response>;
before(async () => {
  POST = (await import("./route")).POST;
});
after(() => harness.restore());

beforeEach(() => {
  idempotencyStore = new InMemoryIdempotencyStore();
  guards.reset();
  guards.setError(null);
  createCommitment.calls.length = 0;
  hasActiveCommitmentForChapter.calls.length = 0;
  listCommitments.calls.length = 0;
  analyticsTrackCommitment.calls.length = 0;
});

const body = {
  bookId: "book-1",
  chapterNumber: 3,
  ifThenPlan: "If I open my laptop after dinner, then I will review my notes.",
  followUpDays: 3,
};

function nativePost(payload: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return POST(
    new Request("http://localhost/app/api/book/me/commitments", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer x", ...headers },
      body: JSON.stringify(payload),
    }),
  );
}

type OkBody = { commitment: BookUserCommitmentItem; created: boolean };

// ── Idempotency ──────────────────────────────────────────────────────────────

describe("idempotency", () => {
  test("commitments POST: a same-key retry creates one commitment and replays the first body", async () => {
    const first = await nativePost(body, { [IDEMPOTENCY_HEADER]: IOS_KEY });
    const firstText = await first.text();
    const retry = await nativePost(body, { [IDEMPOTENCY_HEADER]: IOS_KEY });
    const retryText = await retry.text();

    assert.equal(first.status, 200);
    assert.equal(retry.status, 200);
    assert.equal(retryText, firstText);
    const parsed = JSON.parse(firstText) as OkBody;
    assert.equal(parsed.created, true);
    assert.equal(parsed.commitment.userId, USER);
    assert.equal(typeof parsed.commitment.commitmentId, "string");
    assert.equal((JSON.parse(retryText) as OkBody).commitment.commitmentId, parsed.commitment.commitmentId);

    assert.equal(createCommitment.calls.length, 1);
    // The replay short-circuits before the active-commitment guard runs again.
    assert.equal(hasActiveCommitmentForChapter.calls.length, 1);
    // Seam: the account guard ran on both requests.
    assert.equal(guards.requireActiveBookUser.calls.length, 2);
  });

  test("commitments POST: different keys each create, so the same-key pin is not vacuous", async () => {
    const first = await nativePost(body, { [IDEMPOTENCY_HEADER]: IOS_KEY });
    const second = await nativePost(body, { [IDEMPOTENCY_HEADER]: OTHER_IOS_KEY });

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const firstId = ((await first.json()) as OkBody).commitment.commitmentId;
    const secondId = ((await second.json()) as OkBody).commitment.commitmentId;
    assert.notEqual(secondId, firstId);
    assert.equal(createCommitment.calls.length, 2);
    assert.equal(hasActiveCommitmentForChapter.calls.length, 2);
  });
});
