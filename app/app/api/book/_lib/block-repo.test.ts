/**
 * block-repo.ts seams (CR1-ungated-branch-review-06, invariant 24).
 *
 * Target L: `isBlockedEitherWay` issues both point reads with `ConsistentRead:
 * true`, and `placeBlock` reads the existing block strongly consistently — both
 * the existence check and the re-read after a lost conditional write
 * (`block-repo.ts:174`). Driven against a fake `ddbDoc` via the same
 * `Module._load` pattern as `notification-actor-callsites.test.ts:394-510`
 * (repo-level, not a route seam — `getBlock` is internal to this module).
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const requireCjs = createRequire(import.meta.url);
const CjsModule = requireCjs("node:module") as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = CjsModule._load;

type FakeCommand = { constructor: { name: string }; input: Record<string, unknown> };

let sentGets: Array<Record<string, unknown>> = [];
let existingItem: Record<string, unknown> | null = null;
let putShouldFailConditional = false;

const fakeDdb = {
  async send(cmd: FakeCommand) {
    const name = cmd.constructor.name;
    if (name === "GetCommand") {
      sentGets.push(cmd.input);
      return existingItem ? { Item: existingItem } : {};
    }
    if (name === "PutCommand") {
      if (putShouldFailConditional) {
        const err = new Error("ConditionalCheckFailed") as Error & { name: string };
        err.name = "ConditionalCheckFailedException";
        throw err;
      }
      return {};
    }
    if (name === "QueryCommand") {
      // countBlockedUsers — a COUNT query; never the limiting factor here.
      return { Count: 0, Items: [] };
    }
    return {};
  },
};

CjsModule._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === "server-only") return {};
  if (request === "@/app/app/api/_lib/aws") {
    // block-repo.ts imports ONLY `ddbDoc` from this module.
    return { ddbDoc: fakeDdb };
  }
  return originalLoad.call(this, request, parent, isMain);
};

let isBlockedEitherWay: typeof import("./block-repo").isBlockedEitherWay;
let placeBlock: typeof import("./block-repo").placeBlock;
let getBlock: typeof import("./block-repo").getBlock;

before(async () => {
  ({ isBlockedEitherWay, placeBlock, getBlock } = await import("./block-repo"));
});

after(() => {
  CjsModule._load = originalLoad;
});

beforeEach(() => {
  sentGets = [];
  existingItem = null;
  putShouldFailConditional = false;
});

const TABLE = "book-table-test";

test("L: getBlock issues its point read with ConsistentRead true", async () => {
  await getBlock(TABLE, "user-a", "user-b");
  assert.equal(sentGets.length, 1);
  assert.equal(sentGets[0]?.ConsistentRead, true, "an eventually consistent miss can hide a block placed moments earlier");
});

test("L: isBlockedEitherWay issues BOTH point reads with ConsistentRead true", async () => {
  await isBlockedEitherWay(TABLE, "user-a", "user-b");
  assert.equal(sentGets.length, 2, "both directions are read");
  for (const get of sentGets) {
    assert.equal(get.ConsistentRead, true, "every point read this predicate makes must be strongly consistent");
  }
});

test("L: placeBlock's existence check reads strongly consistently", async () => {
  existingItem = null;
  await placeBlock(TABLE, "user-a", "user-b");
  assert.ok(sentGets.length >= 1, "the existence check ran");
  assert.equal(sentGets[0]?.ConsistentRead, true);
});

test("L: placeBlock's re-read after a lost conditional write reads strongly consistently", async () => {
  // The existence check finds nothing, so the Put is attempted; the Put then
  // loses the conditional race (a concurrent racer won), so placeBlock must
  // re-read the row that racer wrote — that re-read is block-repo.ts:174.
  existingItem = null;
  putShouldFailConditional = true;
  const result = await placeBlock(TABLE, "user-a", "user-b");
  assert.equal(result.created, false, "the losing writer reports the block as already in place");
  assert.equal(sentGets.length, 2, "the existence check AND the post-lost-write re-read both ran");
  for (const get of sentGets) {
    assert.equal(get.ConsistentRead, true, "an eventually consistent re-read here would report a fresh blockedAt (breaking invariant 6)");
  }
});
