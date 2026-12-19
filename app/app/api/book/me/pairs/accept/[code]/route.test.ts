/**
 * `POST /book/me/pairs/accept/{code}` seams.
 *
 * Red-team target (g): invite-accept refusal between a blocked pair. The route
 * hands `acceptPairInvite` an `assertNotBlocked` guard, so this test drives the
 * REAL contract — the guard is invoked with the inviter's id, and what it throws
 * propagates out as the 403 envelope.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "accepter-1", email: "accepter@test" });

let blockedPairs: Array<[string, string]> = [];
let inviterUserId = "inviter-1";
let inviteError: string | null = null;

const isBlockedEitherWay = makeSpy(async (_table: string, a: string, b: string) =>
  blockedPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
);

/**
 * Stands in for the repo: validates the invite, then calls the injected guard
 * exactly where the real `acceptPairInvite` does — after invite validation and
 * BEFORE any write — so a refusal here proves the write was never reached.
 */
let pairWritten = false;
const acceptPairInvite = makeSpy(
  async (
    _table: string,
    _code: string,
    acceptingUserId: string,
    opts: { assertNotBlocked?: (inviterUserId: string) => Promise<void> } = {},
  ) => {
    if (inviteError) return { pair: null, error: inviteError };
    if (opts.assertNotBlocked) await opts.assertNotBlocked(inviterUserId);
    pairWritten = true;
    return {
      pair: { userId: inviterUserId, partnerId: acceptingUserId, status: "active" },
    };
  },
);

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/pair-repo": { acceptPairInvite },
  "@/app/app/api/book/_lib/block-repo": { isBlockedEitherWay },
});

let POST: typeof import("./route").POST;

before(async () => {
  ({ POST } = await import("./route"));
});

after(() => harness.restore());

beforeEach(() => {
  guards.reset();
  blockedPairs = [];
  inviterUserId = "inviter-1";
  inviteError = null;
  pairWritten = false;
  isBlockedEitherWay.calls.length = 0;
  acceptPairInvite.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function acceptRequest(code = "abc123"): Promise<Response> {
  const req = new Request(
    `https://app.chapterflow.ca/app/api/book/me/pairs/accept/${code}`,
    { method: "POST", headers: { authorization: `Bearer ${FAKE_JWT}` } },
  );
  return POST(req, { params: Promise.resolve({ code }) }) as unknown as Promise<Response>;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const payload = (await response.json()) as { error?: { code?: string } };
  return payload.error?.code;
}

test("an accept between unblocked users still forms the pair", async () => {
  const response = await acceptRequest();
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { accepted?: boolean };
  assert.equal(payload.accepted, true);
  assert.equal(pairWritten, true);
});

test("the route always passes an assertNotBlocked guard into the repo", async () => {
  await acceptRequest();
  const opts = acceptPairInvite.calls[0]?.[3] as { assertNotBlocked?: unknown };
  assert.equal(
    typeof opts?.assertNotBlocked,
    "function",
    "without the guard the repo has no way to learn about the block",
  );
});

test("RED-TEAM (g): the accept is refused 403 blocked when the INVITER blocked the accepter", async () => {
  blockedPairs = [["inviter-1", "accepter-1"]];
  const response = await acceptRequest();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "blocked");
  assert.equal(pairWritten, false, "a refused accept must not form a pair");
});

test("RED-TEAM (g): the accept is refused 403 blocked when the ACCEPTER blocked the inviter", async () => {
  blockedPairs = [["accepter-1", "inviter-1"]];
  const response = await acceptRequest();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "blocked");
  assert.equal(pairWritten, false);
});

test("the block check names the accepter and the INVITER resolved from the invite", async () => {
  inviterUserId = "someone-else";
  blockedPairs = [["someone-else", "accepter-1"]];
  const response = await acceptRequest();
  assert.equal(response.status, 403);
  assert.deepEqual(isBlockedEitherWay.calls[0], ["book-table-test", "accepter-1", "someone-else"]);
});

test("an ordinary invite problem is still a 400 pair_error, not the block envelope", async () => {
  inviteError = "Invite expired";
  const response = await acceptRequest();
  assert.equal(response.status, 400);
  assert.equal(await errorCode(response), "pair_error");
  assert.equal(isBlockedEitherWay.calls.length, 0, "an invalid invite need not be block-checked");
});

test("the auth guard error maps to the route envelope without accepting", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await acceptRequest();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "account_inactive");
  assert.equal(acceptPairInvite.calls.length, 0);
});

test("RED-TEAM (g): pair-repo actually CALLS the guard, and does so before any write", async () => {
  // The seams above stub `acceptPairInvite`, so they prove the route supplies a
  // guard — not that the repo honours it. This pins the repo half positionally
  // against its own source: removing the call, or moving it after the writes,
  // fails here.
  const { readFileSync } = await import("node:fs");
  const path = await import("node:path");
  const repoSource = readFileSync(
    path.resolve(import.meta.dirname, "../../../../_lib/pair-repo.ts"),
    "utf8",
  );

  const guardIndex = repoSource.indexOf("opts.assertNotBlocked");
  assert.ok(guardIndex > 0, "acceptPairInvite must invoke the injected block guard");

  const acceptStart = repoSource.indexOf("export async function acceptPairInvite");
  assert.ok(acceptStart > 0);
  const writeIndex = repoSource.indexOf("TransactWriteCommand", acceptStart);
  assert.ok(writeIndex > acceptStart, "acceptPairInvite must contain the pair write");
  assert.ok(
    guardIndex > acceptStart && guardIndex < writeIndex,
    "the block guard must run inside acceptPairInvite and BEFORE the pair is written",
  );
});
