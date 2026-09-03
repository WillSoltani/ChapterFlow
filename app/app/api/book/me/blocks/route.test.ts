/**
 * `/book/me/blocks` seams — POST, GET, and the sibling
 * `DELETE /book/me/blocks/{userId}` (imported here so the whole route family
 * shares one harness and one stub graph rather than duplicating both).
 *
 * Red-team targets (d) idempotent re-POST and (i) active pair ended on block.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import {
  InMemoryIdempotencyStore,
  IDEMPOTENCY_HEADER,
  runIdempotent,
} from "@/app/app/api/book/_lib/idempotency-core";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "user-1", email: "user@test" });

/** blocker -> ordered blocked ids. Stands in for the DynamoDB partition. */
let blocks = new Map<string, Array<{ blockedUserId: string; blockedAt: string }>>();
let activePartnerId: string | null = null;
let placeBlockError: Error | null = null;

const placeBlock = makeSpy(async (_table: string, userId: string, blockedUserId: string) => {
  if (placeBlockError) throw placeBlockError;
  const list = blocks.get(userId) ?? [];
  const existing = list.find((entry) => entry.blockedUserId === blockedUserId);
  if (existing) return { block: { userId, ...existing, createdAt: existing.blockedAt }, created: false };
  const entry = { blockedUserId, blockedAt: `2026-01-0${list.length + 1}T00:00:00.000Z` };
  blocks.set(userId, [...list, entry]);
  return { block: { userId, ...entry, createdAt: entry.blockedAt }, created: true };
});

const listBlockedUsers = makeSpy(async (_table: string, userId: string) =>
  (blocks.get(userId) ?? []).map((entry) => ({
    userId,
    blockedUserId: entry.blockedUserId,
    blockedAt: entry.blockedAt,
    createdAt: entry.blockedAt,
  })),
);

const removeBlock = makeSpy(async (_table: string, userId: string, blockedUserId: string) => {
  blocks.set(userId, (blocks.get(userId) ?? []).filter((e) => e.blockedUserId !== blockedUserId));
});

const getUserActivePair = makeSpy(async (_table: string, userId: string) =>
  activePartnerId ? { userId, partnerId: activePartnerId, status: "active" } : null,
);
let deletePairError: Error | null = null;
const deletePair = makeSpy(async (_table: string, _userId: string, _partnerId: string) => {
  if (deletePairError) throw deletePairError;
  activePartnerId = null;
});

/**
 * A REAL idempotency decision (`runIdempotent`) over an in-memory store, so the
 * dedupe assertions exercise the shipped primitive rather than a mock of it.
 */
let idempotencyStore = new InMemoryIdempotencyStore();

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/block-repo": { placeBlock, listBlockedUsers, removeBlock },
  "@/app/app/api/book/_lib/pair-repo": { getUserActivePair, deletePair },
  "@/app/app/api/book/_lib/idempotency-repo": {
    createDynamoIdempotencyStore: () => idempotencyStore,
  },
  "@/app/app/api/book/_lib/idempotency-core": { IDEMPOTENCY_HEADER, runIdempotent },
});

let POST: typeof import("./route").POST;
let GET: typeof import("./route").GET;
let DELETE: typeof import("./[userId]/route").DELETE;

before(async () => {
  ({ POST, GET } = await import("./route"));
  ({ DELETE } = await import("./[userId]/route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  blocks = new Map();
  activePartnerId = null;
  placeBlockError = null;
  deletePairError = null;
  idempotencyStore = new InMemoryIdempotencyStore();
  for (const spy of [placeBlock, listBlockedUsers, removeBlock, getUserActivePair, deletePair]) {
    spy.calls.length = 0;
  }
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function blockRequest(body: unknown, idempotencyKey?: string): Request {
  return new Request("https://app.chapterflow.ca/app/api/book/me/blocks", {
    method: "POST",
    headers: {
      authorization: `Bearer ${FAKE_JWT}`,
      "content-type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
}

function listRequest(): Request {
  return new Request("https://app.chapterflow.ca/app/api/book/me/blocks", {
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
}

function unblockRequest(userId: string): Promise<Response> {
  const req = new Request(`https://app.chapterflow.ca/app/api/book/me/blocks/${userId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${FAKE_JWT}` },
  });
  return DELETE(req, { params: Promise.resolve({ userId }) }) as unknown as Promise<Response>;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const payload = (await response.json()) as { error?: { code?: string } };
  return payload.error?.code;
}

// ─── POST ────────────────────────────────────────────────────────────────────

test("POST places a block and returns the documented { success: true }", async () => {
  const response = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.equal(guards.requireActiveBookUser.calls.length, 1);
  assert.deepEqual(placeBlock.calls, [["book-table-test", "user-1", "partner-1"]]);
});

test("RED-TEAM (d): re-POSTing the SAME Idempotency-Key places no second block and still returns 200", async () => {
  const first = await POST(blockRequest({ userId: "partner-1" }, "mutation-abc"));
  const second = await POST(blockRequest({ userId: "partner-1" }, "mutation-abc"));

  assert.equal(first.status, 200);
  assert.equal(second.status, 200, "a retry must succeed, not error");
  assert.deepEqual(await second.json(), { success: true });
  assert.equal(placeBlock.calls.length, 1, "the second request must not re-execute the write");
});

test("even with NO Idempotency-Key a repeat block is a success no-op at the repo (defence in depth)", async () => {
  await POST(blockRequest({ userId: "partner-1" }));
  const second = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(second.status, 200);
  assert.equal(placeBlock.calls.length, 2, "no key means the write really is re-attempted");
  assert.equal(
    blocks.get("user-1")?.length,
    1,
    "…and placeBlock's own conditional write is what keeps it a single row",
  );
});

test("RED-TEAM (i): blocking an active partner ENDS the pair on the server", async () => {
  activePartnerId = "partner-1";
  const response = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(response.status, 200);
  assert.deepEqual(deletePair.calls, [["book-table-test", "user-1", "partner-1"]]);
  assert.equal(activePartnerId, null, "the partner's client must stop seeing an active pair");
});

test("blocking a NON-partner leaves an unrelated active pair alone", async () => {
  activePartnerId = "someone-else";
  await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(deletePair.calls.length, 0);
  assert.equal(activePartnerId, "someone-else");
});

test("a failure while ending the pair does NOT undo or fail the durable block", async () => {
  // The block is the safety-critical half. If ending the pair throws, the user
  // must still be blocked and still get a 200 — the pair's directed actions are
  // refused by the enforcement points regardless of whether the row was ended.
  activePartnerId = "partner-1";
  deletePairError = new Error("dynamo unavailable");

  const response = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
  assert.equal(deletePair.calls.length, 1, "the end-pair attempt really happened");
  assert.equal(blocks.get("user-1")?.[0]?.blockedUserId, "partner-1");
});

test("POST rejects a self-block, a missing userId and a non-string userId", async () => {
  for (const body of [{ userId: "user-1" }, {}, { userId: 7 }, { userId: "   " }]) {
    const response = await POST(blockRequest(body));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(await errorCode(response), "invalid_input");
  }
  assert.equal(placeBlock.calls.length, 0, "no invalid request may reach the write");
});

test("a repo-raised block-limit error surfaces as its own 4xx code", async () => {
  placeBlockError = new BookApiError(409, "block_limit_reached", "Too many blocks.");
  const response = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(response.status, 409);
  assert.equal(await errorCode(response), "block_limit_reached");
});

test("the auth guard error maps to the route envelope and never writes", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await POST(blockRequest({ userId: "partner-1" }));
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "account_inactive");
  assert.equal(placeBlock.calls.length, 0);
});

// ─── GET ─────────────────────────────────────────────────────────────────────

test("GET returns blockedUsers keyed exactly `userId` / `blockedAt`", async () => {
  await POST(blockRequest({ userId: "partner-1" }));
  await POST(blockRequest({ userId: "partner-2" }));

  const response = await GET(listRequest());
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {
    blockedUsers: Array<{ userId: string; blockedAt: string }>;
  };
  // A mis-keyed list decodes to empty on iOS and renders blocked users as
  // UNBLOCKED — so the spelling is asserted, not just the contents.
  assert.deepEqual(payload.blockedUsers.map((entry) => entry.userId), ["partner-1", "partner-2"]);
  for (const entry of payload.blockedUsers) {
    assert.equal(typeof entry.blockedAt, "string");
    assert.ok(entry.blockedAt.length > 0);
  }
});

test("GET on an account with no blocks returns an empty list, not an error", async () => {
  const response = await GET(listRequest());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { blockedUsers: [] });
});

// ─── DELETE ──────────────────────────────────────────────────────────────────

test("DELETE unblocks and is a success no-op when repeated", async () => {
  await POST(blockRequest({ userId: "partner-1" }));

  const first = await unblockRequest("partner-1");
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { success: true });
  assert.deepEqual(blocks.get("user-1"), []);

  const second = await unblockRequest("partner-1");
  assert.equal(second.status, 200, "unblocking twice must not error");
  assert.deepEqual(await second.json(), { success: true });
  assert.equal(removeBlock.calls.length, 2);
});

test("DELETE validates the path segment with the same rule as the POST body", async () => {
  const response = await unblockRequest("user-1");
  assert.equal(response.status, 400);
  assert.equal(await errorCode(response), "invalid_input");
  assert.equal(removeBlock.calls.length, 0);
});
