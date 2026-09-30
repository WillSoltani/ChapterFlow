import { test } from "node:test";
import assert from "node:assert/strict";

import {
  IDEMPOTENCY_KEY_MAX_BYTES,
  IDEMPOTENCY_STALE_RESERVATION_MS,
  InMemoryIdempotencyStore,
  runIdempotent,
  type IdempotencyStore,
  type ReserveResult,
} from "./idempotency-core";
import { BookApiError } from "./errors";
import { setLogSink } from "@/lib/logging/logger";

function counter() {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    execute: async () => {
      calls += 1;
      return { status: 200, body: { applied: true, call: calls } };
    },
  };
}

// AMEND adversarial acceptance (contract-level): two POSTs with the SAME key +
// SAME account => ONE application + a replayed outcome.
test("same account + key: executes once and replays the stored outcome", async () => {
  const store = new InMemoryIdempotencyStore();
  const work = counter();

  const first = await runIdempotent({
    store,
    accountId: "acct-a",
    key: "mut-1",
    execute: work.execute,
  });
  const second = await runIdempotent({
    store,
    accountId: "acct-a",
    key: "mut-1",
    execute: work.execute,
  });

  assert.equal(work.calls, 1, "the durable write must be applied exactly once");
  assert.equal(first.kind, "applied");
  assert.equal(second.kind, "replayed");
  // The replayed body is byte-identical to the first application's stored body.
  assert.deepEqual(second.body, first.body);
  assert.equal(second.status, first.status);
});

test("different keys for the same account each execute", async () => {
  const store = new InMemoryIdempotencyStore();
  const work = counter();

  await runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });
  await runIdempotent({ store, accountId: "acct-a", key: "mut-2", execute: work.execute });

  assert.equal(work.calls, 2);
});

test("same key across different accounts does not collide (account-scoped)", async () => {
  const store = new InMemoryIdempotencyStore();
  const work = counter();

  await runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });
  await runIdempotent({ store, accountId: "acct-b", key: "mut-1", execute: work.execute });

  assert.equal(work.calls, 2, "one account's key must never replay another's outcome");
});

test("absent or empty key disables dedupe (header is optional)", async () => {
  const store = new InMemoryIdempotencyStore();
  const work = counter();

  await runIdempotent({ store, accountId: "acct-a", key: null, execute: work.execute });
  await runIdempotent({ store, accountId: "acct-a", key: undefined, execute: work.execute });
  await runIdempotent({ store, accountId: "acct-a", key: "   ", execute: work.execute });

  assert.equal(work.calls, 3, "without a key every request executes, as before dedupe");
});

test("a thrown execution releases the key so a later retry re-executes", async () => {
  const store = new InMemoryIdempotencyStore();
  let calls = 0;

  await assert.rejects(
    runIdempotent({
      store,
      accountId: "acct-a",
      key: "mut-1",
      execute: async () => {
        calls += 1;
        throw new Error("transient downstream failure");
      },
    }),
    /transient downstream failure/,
  );

  // The failed key was NOT poisoned: the same key can be retried and applied.
  const retry = await runIdempotent({
    store,
    accountId: "acct-a",
    key: "mut-1",
    execute: async () => {
      calls += 1;
      return { status: 200, body: { applied: true } };
    },
  });

  assert.equal(calls, 2);
  assert.equal(retry.kind, "applied");
});

test("a concurrent in-progress reservation short-circuits without executing", async () => {
  // A store fixed in the "in_progress" state models a duplicate that arrives
  // while the first request is still executing: it must NOT run execute again.
  const inProgressStore: IdempotencyStore = {
    async reserve(): Promise<ReserveResult> {
      return { kind: "in_progress" };
    },
    async complete() {},
    async release() {},
  };
  let calls = 0;

  const result = await runIdempotent({
    store: inProgressStore,
    accountId: "acct-a",
    key: "mut-1",
    execute: async () => {
      calls += 1;
      return { status: 200, body: {} };
    },
  });

  assert.equal(calls, 0, "a concurrent duplicate must not double-apply");
  assert.equal(result.kind, "in_progress");
});

// Guards the durable-store contract InMemoryIdempotencyStore stands in for:
// reserve is single-winner, replay carries the stored outcome verbatim.
test("store: reserve is single-winner and replay returns the stored outcome", async () => {
  const store = new InMemoryIdempotencyStore();

  assert.deepEqual(await store.reserve("acct-a", "k"), { kind: "reserved" });
  assert.deepEqual(await store.reserve("acct-a", "k"), { kind: "in_progress" });

  await store.complete("acct-a", "k", { status: 201, bodyJson: '{"ok":1}' });
  const replay = await store.reserve("acct-a", "k");
  assert.equal(replay.kind, "replay");
  assert.deepEqual(
    replay.kind === "replay" ? replay.outcome : null,
    { status: 201, bodyJson: '{"ok":1}' },
  );
});

// ---------------------------------------------------------------------------
// CR1-backend-deployability-04 (invariants 14-18): stale takeover, applied
// writes never 5xx, and key validation. Additive: every test above is unchanged.
// ---------------------------------------------------------------------------

test("the stale window outlasts the 45 s server-function timeout", () => {
  // infra/lib/chapterflow-frontend-stack.ts: ServerFn and AdminFn both run with
  // `timeout: cdk.Duration.seconds(45)`. A reservation younger than that may
  // still have a live executor, so it must never be taken over.
  assert.ok(
    IDEMPOTENCY_STALE_RESERVATION_MS > 45_000,
    `stale window ${IDEMPOTENCY_STALE_RESERVATION_MS} ms must exceed the 45 s Lambda timeout`,
  );
});

test("a reservation older than the stale window is taken over by exactly one of two concurrent callers", async () => {
  let now = 1_700_000_000_000;
  const store = new InMemoryIdempotencyStore({ now: () => now });

  // A first attempt reserved the key and then crashed: never completed, never released.
  assert.deepEqual(await store.reserve("acct-a", "mut-1"), { kind: "reserved" });

  const work = counter();
  const run = () =>
    runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });

  // Exactly at the window edge the reservation is still live: 409 path, nothing runs.
  now += IDEMPOTENCY_STALE_RESERVATION_MS;
  assert.equal((await run()).kind, "in_progress");
  assert.equal(work.calls, 0, "a reservation inside the window is never taken over");

  // Past the window, two retries race: exactly one takes over and executes.
  now += 1;
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(work.calls, 1, "exactly one concurrent caller may take over a stale reservation");
  assert.deepEqual([a.kind, b.kind].sort(), ["applied", "in_progress"]);

  // The winner stored its outcome, so the next retry replays it.
  const replay = await run();
  assert.equal(replay.kind, "replayed");
  assert.equal(work.calls, 1);
});

test("a completed record is never taken over", async () => {
  let now = 1_700_000_000_000;
  const store = new InMemoryIdempotencyStore({ now: () => now });
  const work = counter();
  const run = () =>
    runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });

  const first = await run();
  assert.equal(first.kind, "applied");

  // Far past the stale window (but inside the 24 h replay TTL) it still replays.
  now += 23 * 60 * 60 * 1000;
  const later = await run();
  assert.equal(later.kind, "replayed");
  assert.deepEqual(later.body, first.body);
  assert.equal(work.calls, 1, "a completed write must never be re-executed");
});

test("complete() failure after a successful execute returns the applied result and logs idempotency_complete_failed", async (t) => {
  const inner = new InMemoryIdempotencyStore();
  let completeCalls = 0;
  const store: IdempotencyStore = {
    reserve: (accountId, key) => inner.reserve(accountId, key),
    release: (accountId, key) => inner.release(accountId, key),
    async complete() {
      completeCalls += 1;
      throw new Error("ddb down");
    },
  };
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  t.after(() => setLogSink());

  let executed = 0;
  const result = await runIdempotent({
    store,
    accountId: "acct-a",
    key: "mut-1",
    execute: async () => {
      executed += 1;
      return { status: 201, body: { entry: { id: "applied-1" } } };
    },
  });

  // The write applied, so the caller gets the applied result, never a 5xx.
  assert.equal(executed, 1);
  assert.equal(result.kind, "applied");
  assert.equal(result.kind === "applied" ? result.status : null, 201);
  assert.deepEqual(result.kind === "applied" ? result.body : null, { entry: { id: "applied-1" } });
  // One bounded retry inside the request, then give up.
  assert.equal(completeCalls, 2, "complete() is retried exactly once");
  const events = lines.map((line) => JSON.parse(line) as { event?: string; level?: string });
  const failed = events.filter(({ event }) => event === "idempotency_complete_failed");
  assert.equal(failed.length, 1, "the unrecorded outcome is logged once");
  assert.equal(failed[0]?.level, "error");

  // The reservation is NOT released (a release would let a retry re-apply the write at once).
  assert.deepEqual(await inner.reserve("acct-a", "mut-1"), { kind: "in_progress" });
});

test("a complete() that fails once and then succeeds stores the outcome without logging a failure", async (t) => {
  const inner = new InMemoryIdempotencyStore();
  let completeCalls = 0;
  const store: IdempotencyStore = {
    reserve: (accountId, key) => inner.reserve(accountId, key),
    release: (accountId, key) => inner.release(accountId, key),
    async complete(accountId, key, outcome) {
      completeCalls += 1;
      if (completeCalls === 1) throw new Error("transient throttle");
      await inner.complete(accountId, key, outcome);
    },
  };
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  t.after(() => setLogSink());

  const work = counter();
  const first = await runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });
  const second = await runIdempotent({ store, accountId: "acct-a", key: "mut-1", execute: work.execute });

  assert.equal(first.kind, "applied");
  assert.equal(second.kind, "replayed");
  assert.equal(work.calls, 1);
  assert.equal(
    lines.some((line) => line.includes("idempotency_complete_failed")),
    false,
  );
});

test("over-long, whitespace and control-character keys return 400 invalid_idempotency_key and execute nothing", async () => {
  let storeCalls = 0;
  const store: IdempotencyStore = {
    async reserve() {
      storeCalls += 1;
      return { kind: "reserved" };
    },
    async complete() {
      storeCalls += 1;
    },
    async release() {
      storeCalls += 1;
    },
  };
  const invalidKeys: Array<[string, string]> = [
    ["over-long (5000 chars)", "x".repeat(5000)],
    ["one byte over the maximum", "x".repeat(IDEMPOTENCY_KEY_MAX_BYTES + 1)],
    ["multi-byte characters over the byte maximum", "é".repeat(IDEMPOTENCY_KEY_MAX_BYTES / 2 + 1)],
    ["inner space", "has space"],
    ["inner tab", "tab\tkey"],
    ["inner newline", "line\nbreak"],
    ["no-break space", "nbsp key"],
    ["C0 control", "ctl\u0001char"],
    ["NUL", "nul\u0000key"],
    ["DEL", "del\u007fkey"],
    ["C1 control", "c1\u0085key"],
  ];
  for (const [label, key] of invalidKeys) {
    let executed = 0;
    await assert.rejects(
      runIdempotent({
        store,
        accountId: "acct-a",
        key,
        execute: async () => {
          executed += 1;
          return { status: 200, body: {} };
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof BookApiError, `${label}: expected a BookApiError`);
        assert.equal(error.status, 400, label);
        assert.equal(error.code, "invalid_idempotency_key", label);
        return true;
      },
      label,
    );
    assert.equal(executed, 0, `${label}: nothing may execute`);
  }
  assert.equal(storeCalls, 0, "an invalid key never reaches the store");
});

test("every iOS key family is accepted", async () => {
  // Fixtures copied from the key minting in the iOS client at integration ea093c9:
  //   bare UUID().uuidString  Packages/Persistence/Sources/Persistence/Offline/PendingMutation.swift:112
  //   annotation-create:/-delete:  Packages/Persistence/Sources/Persistence/Offline/SyncPayloads.swift:4-12
  //   safety-block./safety-report.  Packages/SocialFeature/Sources/SocialFeature/Safety/SafetyJournal.swift:101-119
  //     (instanceID = UUID().uuidString, LiveSocialRepository.swift:20; reportKey = "report.<instance>.<seq>")
  //   review-grade.  Packages/EngagementFeature/Sources/EngagementFeature/Reviews/ReviewGradeJournal.swift:86-93
  //     (instanceID = UUID().uuidString, ReviewsRepository.swift:142; cardId as the server mints it,
  //      `${bookId}:ch${NN}-${cardId}`, app/app/api/book/_lib/fsrs-repo.ts:45)
  // Account and user ids are Cognito subs (lowercase UUIDs); sequences are UInt64.
  const acct = "9c1e8f2a-4b7d-4e61-a3f0-5d2b7c8e9f10";
  const otherUser = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const instance = "6F9619FF-8B86-D011-B42D-00C04FC964FF";
  const localAnnotation = "C56A4180-65AA-42EC-A945-5FD21DEC0538";
  const card = "the-psychology-of-money-timeless-lessons-on-wealth-greed-and-happiness:ch12-rc-3";
  const maxSeq = "18446744073709551615";
  const keys = [
    "3F2504E0-4F89-41D3-9A0C-0305E82C3301",
    `annotation-create:${localAnnotation}`,
    `annotation-delete:${localAnnotation}`,
    `safety-block.${acct}.${otherUser}.${instance}.0`,
    `safety-block.${acct}.${otherUser}.${instance}.${maxSeq}`,
    `safety-report.${acct}.report.${instance}.7`,
    `review-grade.${acct}.${card}.${instance}.${maxSeq}`,
    // The byte maximum itself is accepted (and it is at least 256).
    "k".repeat(IDEMPOTENCY_KEY_MAX_BYTES),
  ];
  assert.ok(IDEMPOTENCY_KEY_MAX_BYTES >= 256);

  const store = new InMemoryIdempotencyStore();
  for (const key of keys) {
    const work = counter();
    const first = await runIdempotent({ store, accountId: acct, key, execute: work.execute });
    const second = await runIdempotent({ store, accountId: acct, key, execute: work.execute });
    assert.equal(first.kind, "applied", key);
    assert.equal(second.kind, "replayed", `${key} must dedupe, not just pass`);
    assert.equal(work.calls, 1, key);
  }
});
