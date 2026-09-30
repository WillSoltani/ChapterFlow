import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { installRouteHarness } from "@/tests/_lib/route-harness";
import { IDEMPOTENCY_STALE_RESERVATION_MS } from "./idempotency-core";

// CR1-backend-deployability-04 (invariants 14-15): the DynamoDB idempotency
// store. `idempotency-repo.ts` imports `server-only` and the shared doc client,
// so the route harness stubs both before a dynamic import, and a small fake doc
// client evaluates the exact condition expressions the store sends. The fake is
// strict: an expression clause it does not understand throws, so a changed
// condition fails here instead of silently passing.

type Item = Record<string, unknown>;
type SentCommand = { name: string; input: Record<string, unknown> };

class ConditionalCheckFailed extends Error {
  constructor() {
    super("The conditional request failed");
    this.name = "ConditionalCheckFailedException";
  }
}

function resolveOperand(
  token: string,
  item: Item | undefined,
  names: Record<string, string>,
  values: Record<string, unknown>,
): unknown {
  if (token.startsWith(":")) {
    assert.ok(token in values, `missing ExpressionAttributeValue ${token}`);
    return values[token];
  }
  const attribute = token.startsWith("#") ? names[token] : token;
  assert.ok(attribute, `missing ExpressionAttributeName ${token}`);
  return item?.[attribute];
}

/** Evaluates `a AND b AND ...` of `attribute_not_exists(x)`, `x = y` and `x < y`. */
function evaluateCondition(
  expression: string,
  item: Item | undefined,
  names: Record<string, string>,
  values: Record<string, unknown>,
): boolean {
  return expression.split(/\s+AND\s+/).every((raw) => {
    const clause = raw.trim();
    const notExists = /^attribute_not_exists\((\S+)\)$/.exec(clause);
    if (notExists) return resolveOperand(notExists[1] ?? "", item, names, values) === undefined;
    const binary = /^(\S+)\s*(=|<)\s*(\S+)$/.exec(clause);
    if (!binary) throw new Error(`fake doc client: unsupported condition clause "${clause}"`);
    const [, leftToken = "", operator, rightToken = ""] = binary;
    const left = resolveOperand(leftToken, item, names, values);
    const right = resolveOperand(rightToken, item, names, values);
    if (left === undefined || right === undefined) return false;
    return operator === "=" ? left === right : (left as string) < (right as string);
  });
}

function applySet(
  expression: string,
  item: Item,
  names: Record<string, string>,
  values: Record<string, unknown>,
): void {
  const match = /^SET\s+(.+)$/.exec(expression.trim());
  if (!match) throw new Error(`fake doc client: unsupported update "${expression}"`);
  for (const assignment of (match[1] ?? "").split(",")) {
    const [lhs = "", rhs = ""] = assignment.split("=").map((part) => part.trim());
    const attribute = lhs.startsWith("#") ? names[lhs] : lhs;
    assert.ok(attribute, `missing ExpressionAttributeName ${lhs}`);
    item[attribute] = resolveOperand(rhs, item, names, values);
  }
}

const table = new Map<string, Item>();
const sent: SentCommand[] = [];
/** Runs after each GetCommand resolves; lets a test change the record between read and write. */
let afterGet: (() => void) | null = null;

const keyOf = (key: { PK: unknown; SK: unknown }) => `${String(key.PK)}|${String(key.SK)}`;

const fakeDoc = {
  async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
    // Yield first so concurrent callers interleave the way independent requests do.
    await Promise.resolve();
    const name = command.constructor.name;
    const input = command.input;
    sent.push({ name, input });
    const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
    const condition = input.ConditionExpression as string | undefined;

    if (name === "PutCommand") {
      const item = input.Item as Item & { PK: unknown; SK: unknown };
      const id = keyOf(item);
      if (condition && !evaluateCondition(condition, table.get(id), names, values)) {
        throw new ConditionalCheckFailed();
      }
      table.set(id, { ...item });
      return {};
    }
    if (name === "GetCommand") {
      const found = table.get(keyOf(input.Key as { PK: unknown; SK: unknown }));
      const result = { Item: found ? { ...found } : undefined };
      const hook = afterGet;
      afterGet = null;
      hook?.();
      return result;
    }
    if (name === "UpdateCommand") {
      const key = input.Key as { PK: unknown; SK: unknown };
      const id = keyOf(key);
      const current = table.get(id);
      if (condition && !evaluateCondition(condition, current, names, values)) {
        throw new ConditionalCheckFailed();
      }
      const next: Item = { ...(current ?? { PK: key.PK, SK: key.SK }) };
      applySet(input.UpdateExpression as string, next, names, values);
      table.set(id, next);
      return {};
    }
    if (name === "DeleteCommand") {
      const id = keyOf(input.Key as { PK: unknown; SK: unknown });
      if (condition && !evaluateCondition(condition, table.get(id), names, values)) {
        throw new ConditionalCheckFailed();
      }
      table.delete(id);
      return {};
    }
    throw new Error(`fake doc client: unexpected command ${name}`);
  },
};

const harness = installRouteHarness({
  "@/app/app/api/_lib/aws": { ddbDoc: fakeDoc },
});

let createDynamoIdempotencyStore: typeof import("./idempotency-repo").createDynamoIdempotencyStore;

before(async () => {
  ({ createDynamoIdempotencyStore } = await import("./idempotency-repo"));
});

after(() => harness.restore());

beforeEach(() => {
  table.clear();
  sent.length = 0;
  afterGet = null;
});

const TABLE = "ChapterFlowApp-test";
const ROUTE = "commitments.post";
const ACCOUNT = "9c1e8f2a-4b7d-4e61-a3f0-5d2b7c8e9f10";
const KEY = "3F2504E0-4F89-41D3-9A0C-0305E82C3301";
const PK = `BOOKUSER#${ACCOUNT}`;
const SK = `IDEMPOTENCY#${ROUTE}#${KEY}`;
const NOW = Date.parse("2026-09-30T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function seed(record: Item): void {
  table.set(`${PK}|${SK}`, {
    PK,
    SK,
    entity: "BOOK_IDEMPOTENCY",
    ttl: Math.floor(NOW / 1000) + 3600,
    ...record,
  });
}

function takeoverCommands(): SentCommand[] {
  return sent.filter(({ name }) => name === "UpdateCommand");
}

test("dynamo store: a first reserve is a single-winner conditional put", async () => {
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });
  const results = await Promise.all([store.reserve(ACCOUNT, KEY), store.reserve(ACCOUNT, KEY)]);
  assert.deepEqual(results.map(({ kind }) => kind).sort(), ["in_progress", "reserved"]);

  const put = sent.find(({ name }) => name === "PutCommand");
  assert.ok(put);
  assert.equal(put.input.ConditionExpression, "attribute_not_exists(SK)");
  const item = put.input.Item as Item;
  assert.equal(item.PK, PK);
  assert.equal(item.SK, SK);
  assert.equal(item.status, "in_progress");
  assert.equal(item.createdAt, iso(NOW));
  // Completed records keep replaying for 24 h (RECORD_TTL_SECONDS is unchanged).
  assert.equal(item.ttl, Math.floor(NOW / 1000) + 24 * 60 * 60);
});

test("dynamo store: a reservation older than the stale window is taken over by exactly one of two concurrent callers", async () => {
  seed({ status: "in_progress", createdAt: iso(NOW - IDEMPOTENCY_STALE_RESERVATION_MS - 1) });
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });

  const results = await Promise.all([store.reserve(ACCOUNT, KEY), store.reserve(ACCOUNT, KEY)]);
  assert.deepEqual(results.map(({ kind }) => kind).sort(), ["in_progress", "reserved"]);

  // The takeover is a conditional write: only an in_progress record older than
  // the cutoff may be claimed, so the loser's identical write fails its condition.
  const takeovers = takeoverCommands();
  assert.equal(takeovers.length, 2, "both callers attempt the conditional takeover");
  for (const { input } of takeovers) {
    assert.equal(input.ConditionExpression, "#status = :inProgress AND createdAt < :cutoff");
    assert.deepEqual(input.Key, { PK, SK });
    const names = input.ExpressionAttributeNames as Record<string, string>;
    const values = input.ExpressionAttributeValues as Record<string, unknown>;
    assert.equal(names["#status"], "status");
    assert.equal(values[":inProgress"], "in_progress");
    assert.equal(values[":cutoff"], iso(NOW - IDEMPOTENCY_STALE_RESERVATION_MS));
  }
  // The winner restarted the reservation clock and its TTL.
  const record = table.get(`${PK}|${SK}`);
  assert.equal(record?.status, "in_progress");
  assert.equal(record?.createdAt, iso(NOW));
  assert.equal(record?.ttl, Math.floor(NOW / 1000) + 24 * 60 * 60);
});

test("dynamo store: a fresh in_progress reservation is not taken over", async () => {
  seed({ status: "in_progress", createdAt: iso(NOW - IDEMPOTENCY_STALE_RESERVATION_MS) });
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });

  assert.deepEqual(await store.reserve(ACCOUNT, KEY), { kind: "in_progress" });
  assert.equal(table.get(`${PK}|${SK}`)?.createdAt, iso(NOW - IDEMPOTENCY_STALE_RESERVATION_MS));
});

test("dynamo store: a completed record is never taken over", async () => {
  seed({
    status: "completed",
    createdAt: iso(NOW - 23 * 60 * 60 * 1000),
    responseStatus: 201,
    responseBody: '{"ok":1}',
  });
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });

  assert.deepEqual(await store.reserve(ACCOUNT, KEY), {
    kind: "replay",
    outcome: { status: 201, bodyJson: '{"ok":1}' },
  });
  assert.equal(takeoverCommands().length, 0, "a completed record is never written by reserve");
  assert.equal(table.get(`${PK}|${SK}`)?.status, "completed");
});

test("dynamo store: a record completed between the read and the takeover is not taken over and replays", async () => {
  seed({ status: "in_progress", createdAt: iso(NOW - 10 * IDEMPOTENCY_STALE_RESERVATION_MS) });
  // The stale executor finishes right after our read: the takeover's condition
  // must refuse the now-completed record.
  afterGet = () => {
    const record = table.get(`${PK}|${SK}`);
    assert.ok(record);
    Object.assign(record, { status: "completed", responseStatus: 200, responseBody: '{"late":true}' });
  };
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });

  assert.deepEqual(await store.reserve(ACCOUNT, KEY), {
    kind: "replay",
    outcome: { status: 200, bodyJson: '{"late":true}' },
  });
  assert.equal(table.get(`${PK}|${SK}`)?.status, "completed");
});

test("dynamo store: release stays conditional on in_progress and never deletes a completed record", async () => {
  seed({ status: "completed", createdAt: iso(NOW), responseStatus: 200, responseBody: "{}" });
  const store = createDynamoIdempotencyStore(TABLE, ROUTE, { now: () => NOW });

  await store.release(ACCOUNT, KEY);
  assert.equal(table.get(`${PK}|${SK}`)?.status, "completed");
  const del = sent.find(({ name }) => name === "DeleteCommand");
  assert.equal(del?.input.ConditionExpression, "#status = :inProgress");
});
