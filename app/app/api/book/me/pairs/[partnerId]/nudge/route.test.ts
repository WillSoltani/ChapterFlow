/**
 * Nudge route seams (WP-BE-MODERATION-01, invariant 1;
 * CR1-ungated-branch-review-11, invariants 25-27).
 *
 * Red-team targets (a) and (b): reverting the block check in route.ts must make
 * a named test here FAIL. Both directions are asserted separately, because a
 * one-directional check passes half of them.
 *
 * Targets M and N: reverting the `blockedByActorFilter` handling, or the slot
 * release it triggers, must make a named test here FAIL.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "sender-1", email: "sender@test" });

let activePartnerId: string | null = "partner-1";
/** Pairs (a,b) for which isBlockedEitherWay resolves true, order-insensitive. */
let blockedPairs: Array<[string, string]> = [];
let nudgeClaimed = true;
const CLAIMED_DAY_KEY = "2026-09-28";
/** When true, createNotification resolves as refused by the actor filter. */
let actorFilterBlocked = false;
let releaseShouldFail = false;
/** When true, createNotification rejects (a genuine delivery error, not a block). */
let notificationShouldThrow = false;

const getUserActivePair = makeSpy(async (_table: string, _userId: string) =>
  activePartnerId ? { userId: "sender-1", partnerId: activePartnerId, status: "active" } : null,
);
const recordNudgeSent = makeSpy(async (_t: string, _u: string, _p: string) => ({
  claimed: nudgeClaimed,
  dayKey: CLAIMED_DAY_KEY,
}));
const releaseNudgeSent = makeSpy(async (_t: string, _u: string, _p: string, _dayKey: string) => {
  if (releaseShouldFail) throw new Error("dynamo unavailable");
});
const isBlockedEitherWay = makeSpy(async (_table: string, a: string, b: string) =>
  blockedPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
);
const createNotification = makeSpy(async (_table: string, _params: Record<string, unknown>) => {
  if (notificationShouldThrow) throw new Error("dynamo unavailable");
  return actorFilterBlocked
    ? { created: false, emailSent: false, pushSent: false, blockedByActorFilter: true }
    : { created: true };
});

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/pair-repo": { getUserActivePair, recordNudgeSent, releaseNudgeSent },
  "@/app/app/api/book/_lib/block-repo": { isBlockedEitherWay },
  "@/app/app/api/book/_lib/notifications-repo": { createNotification },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  activePartnerId = "partner-1";
  blockedPairs = [];
  nudgeClaimed = true;
  actorFilterBlocked = false;
  releaseShouldFail = false;
  notificationShouldThrow = false;
  getUserActivePair.calls.length = 0;
  recordNudgeSent.calls.length = 0;
  releaseNudgeSent.calls.length = 0;
  isBlockedEitherWay.calls.length = 0;
  createNotification.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function nudge(partnerId = "partner-1"): Promise<Response> {
  const req = new Request(
    `https://app.chapterflow.ca/app/api/book/me/pairs/${partnerId}/nudge`,
    { method: "POST", headers: { authorization: `Bearer ${FAKE_JWT}` } },
  );
  return POST(req, { params: Promise.resolve({ partnerId }) }) as unknown as Promise<Response>;
}

async function envelope(response: Response): Promise<{ code?: string; message?: string }> {
  const payload = (await response.json()) as { error?: { code?: string; message?: string } };
  return payload.error ?? {};
}

test("a nudge between unblocked partners still succeeds and notifies", async () => {
  const response = await nudge();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: true });
  assert.equal(guards.requireActiveBookUser.calls.length, 1);
  assert.equal(recordNudgeSent.calls.length, 1);
  assert.equal(createNotification.calls.length, 1);
});

test("the nudge notification carries the sender as actorUserId", async () => {
  await nudge();
  const params = createNotification.calls[0]?.[1] as Record<string, unknown>;
  assert.equal(params.actorUserId, "sender-1", "the block filter is inert without an actor");
  assert.equal(params.userId, "partner-1");
});

test("RED-TEAM (a): a nudge is refused 403 blocked when the RECIPIENT blocked the sender", async () => {
  blockedPairs = [["partner-1", "sender-1"]];
  const response = await nudge();
  assert.equal(response.status, 403);
  assert.equal((await envelope(response)).code, "blocked");
  assert.equal(recordNudgeSent.calls.length, 0, "a refused nudge must not burn the daily slot");
  assert.equal(createNotification.calls.length, 0, "no notification may be created");
});

test("RED-TEAM (b): a nudge is refused 403 blocked when the SENDER blocked the recipient", async () => {
  blockedPairs = [["sender-1", "partner-1"]];
  const response = await nudge();
  assert.equal(response.status, 403);
  assert.equal((await envelope(response)).code, "blocked");
  assert.equal(recordNudgeSent.calls.length, 0);
  assert.equal(createNotification.calls.length, 0);
});

test("the refusal message never discloses WHICH party placed the block", async () => {
  blockedPairs = [["partner-1", "sender-1"]];
  const recipientBlocked = await envelope(await nudge());
  blockedPairs = [["sender-1", "partner-1"]];
  const senderBlocked = await envelope(await nudge());
  assert.equal(recipientBlocked.message, senderBlocked.message);
  assert.doesNotMatch(String(recipientBlocked.message), /block(ed|s)? you/i);
});

test("the block check runs against the acting user and the path partner", async () => {
  blockedPairs = [["partner-1", "sender-1"]];
  await nudge();
  assert.deepEqual(isBlockedEitherWay.calls[0], ["book-table-test", "sender-1", "partner-1"]);
});

test("a missing pair is still 404 before any block read", async () => {
  activePartnerId = null;
  const response = await nudge();
  assert.equal(response.status, 404);
  assert.equal((await envelope(response)).code, "pair_not_found");
});

test("the auth guard error maps to the route envelope without touching blocks", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await nudge();
  assert.equal(response.status, 403);
  assert.equal((await envelope(response)).code, "account_inactive");
  assert.equal(isBlockedEitherWay.calls.length, 0);
});

test("a nudge over the daily cap is 429 nudge_limit and never reaches createNotification", async () => {
  nudgeClaimed = false;
  const response = await nudge();
  assert.equal(response.status, 429);
  assert.equal((await envelope(response)).code, "nudge_limit");
  assert.equal(createNotification.calls.length, 0);
  assert.equal(releaseNudgeSent.calls.length, 0, "nothing was claimed, so nothing needs releasing");
});

// ─── CR1-ungated-branch-review-11 (targets M, N) ───────────────────────────────

test("M: a nudge refused by the notification actor filter answers 403 blocked, not sent:true", async () => {
  actorFilterBlocked = true;
  const response = await nudge();
  assert.equal(response.status, 403);
  assert.equal((await envelope(response)).code, "blocked");
});

test("N: a nudge refused by the actor filter releases exactly the slot THIS request claimed", async () => {
  actorFilterBlocked = true;
  await nudge();
  assert.equal(releaseNudgeSent.calls.length, 1);
  assert.deepEqual(
    releaseNudgeSent.calls[0],
    ["book-table-test", "sender-1", "partner-1", CLAIMED_DAY_KEY],
    "the release must carry the sender, the partner and the EXACT day key recordNudgeSent returned",
  );
});

test("a slot-release failure still answers 403 blocked, never a silent 200", async () => {
  actorFilterBlocked = true;
  releaseShouldFail = true;
  const response = await nudge();
  assert.equal(response.status, 403);
  assert.equal((await envelope(response)).code, "blocked");
  assert.equal(releaseNudgeSent.calls.length, 1, "the release was attempted even though it failed");
});

test("a nudge that IS delivered still answers sent:true and never releases the slot", async () => {
  actorFilterBlocked = false;
  const response = await nudge();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { sent: true });
  assert.equal(releaseNudgeSent.calls.length, 0);
});

// ─── V0-09 (C): a failed notification is never reported as sent ─────────────────

test("createNotification throwing answers sent:false", async () => {
  notificationShouldThrow = true;
  const response = await nudge();
  assert.equal(response.status, 503);
  const body = (await response.json()) as { sent?: unknown; error?: { code?: string } };
  assert.notEqual(body.sent, true, "a failed delivery must never answer sent:true");
  assert.equal(body.sent, undefined, "the failure uses the route's error envelope, not a success body");
  assert.equal(body.error?.code, "nudge_unavailable");
  assert.equal(createNotification.calls.length, 1);
  assert.equal(releaseNudgeSent.calls.length, 1, "the slot this request claimed is released");
  assert.deepEqual(
    releaseNudgeSent.calls[0],
    ["book-table-test", "sender-1", "partner-1", CLAIMED_DAY_KEY],
    "exactly the (partner, dayKey) marker THIS request claimed",
  );
});

test("a notification failure whose slot release also fails still answers the error, never sent:true", async () => {
  notificationShouldThrow = true;
  releaseShouldFail = true;
  const response = await nudge();
  assert.equal(response.status, 503);
  assert.equal((await envelope(response)).code, "nudge_unavailable");
  assert.equal(releaseNudgeSent.calls.length, 1, "the release was attempted even though it failed");
});
