/**
 * `POST /book/me/gifts/{code}/claim` seams.
 *
 * Red-team target (h): gift-claim refusal between a blocked pair. A gift is a
 * directed action between two named people, so the same 403 `blocked` envelope
 * applies — and the code must survive the refusal unredeemed.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { guardStub, installRouteHarness, makeSpy } from "@/tests/_lib/route-harness";

const guards = guardStub({ sub: "claimer-1", email: "claimer@test" });

let blockedPairs: Array<[string, string]> = [];
let gift: Record<string, unknown> | null = {
  code: "GIFT1",
  giverUserId: "giver-1",
  status: "active",
  giftType: "pro_week",
};

const isBlockedEitherWay = makeSpy(async (_table: string, a: string, b: string) =>
  blockedPairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a)),
);
const getGiftCode = makeSpy(async (_table: string, _code: string) => gift);
const redeemGiftCode = makeSpy(async (_table: string, _args: Record<string, unknown>) => undefined);

const harness = installRouteHarness({
  "@/app/app/api/book/_lib/account-guard": {
    requireActiveBookUser: guards.requireActiveBookUser,
  },
  "@/app/app/api/book/_lib/env": { getBookTableName: async () => "book-table-test" },
  "./env": { getBookTableName: async () => "book-table-test" },
  "@/app/app/api/book/_lib/gift-repo": { getGiftCode, redeemGiftCode },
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
  gift = { code: "GIFT1", giverUserId: "giver-1", status: "active", giftType: "pro_week" };
  isBlockedEitherWay.calls.length = 0;
  getGiftCode.calls.length = 0;
  redeemGiftCode.calls.length = 0;
});

const FAKE_JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig";

function claim(code = "gift1"): Promise<Response> {
  const req = new Request(
    `https://app.chapterflow.ca/app/api/book/me/gifts/${code}/claim`,
    { method: "POST", headers: { authorization: `Bearer ${FAKE_JWT}` } },
  );
  return POST(req, { params: Promise.resolve({ code }) }) as unknown as Promise<Response>;
}

async function errorCode(response: Response): Promise<string | undefined> {
  const payload = (await response.json()) as { error?: { code?: string } };
  return payload.error?.code;
}

test("an unblocked claim still redeems the gift", async () => {
  const response = await claim();
  assert.equal(response.status, 200);
  const payload = (await response.json()) as { redeemed?: boolean };
  assert.equal(payload.redeemed, true);
  assert.equal(redeemGiftCode.calls.length, 1);
});

test("RED-TEAM (h): the claim is refused 403 blocked when the GIVER blocked the claimer", async () => {
  blockedPairs = [["giver-1", "claimer-1"]];
  const response = await claim();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "blocked");
  assert.equal(redeemGiftCode.calls.length, 0, "a refused claim must leave the code unredeemed");
});

test("RED-TEAM (h): the claim is refused 403 blocked when the CLAIMER blocked the giver", async () => {
  blockedPairs = [["claimer-1", "giver-1"]];
  const response = await claim();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "blocked");
  assert.equal(redeemGiftCode.calls.length, 0);
});

test("the block check names the claimer and the giver resolved from the code", async () => {
  blockedPairs = [["giver-1", "claimer-1"]];
  await claim();
  assert.deepEqual(isBlockedEitherWay.calls[0], ["book-table-test", "claimer-1", "giver-1"]);
});

test("a gift with no usable giver id skips the check rather than comparing against 'undefined'", async () => {
  gift = { code: "GIFT1", status: "active", giftType: "pro_week" };
  const response = await claim();
  assert.equal(response.status, 200);
  assert.equal(isBlockedEitherWay.calls.length, 0);
});

test("the pre-existing gift errors still take precedence and are unchanged", async () => {
  gift = null;
  assert.equal(await errorCode(await claim()), "gift_not_found");

  gift = { code: "GIFT1", giverUserId: "giver-1", status: "redeemed" };
  assert.equal(await errorCode(await claim()), "already_redeemed");

  gift = { code: "GIFT1", giverUserId: "giver-1", status: "expired" };
  assert.equal(await errorCode(await claim()), "gift_expired");

  gift = { code: "GIFT1", giverUserId: "claimer-1", status: "active" };
  assert.equal(await errorCode(await claim()), "self_redeem");

  assert.equal(redeemGiftCode.calls.length, 0);
});

test("the auth guard error maps to the route envelope without redeeming", async () => {
  guards.setError(new BookApiError(403, "account_inactive", "An active account is required."));
  const response = await claim();
  assert.equal(response.status, 403);
  assert.equal(await errorCode(response), "account_inactive");
  assert.equal(redeemGiftCode.calls.length, 0);
});
