/**
 * Data-retention TTL helpers (#16).
 *
 * Two guards:
 *  1. `ttlEpochSeconds` returns a future epoch in SECONDS (not ms).
 *  2. `retentionPolicyFor` is the canonical ttl-vs-durable table — this test
 *     pins WHICH entity classes get a DynamoDB TTL so a future writer cannot
 *     silently flip a compliance/finance/fraud class to "expiring".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ttlEpochSeconds,
  retentionPolicyFor,
  RETENTION_DAYS_18_MONTHS,
  RETENTION_DAYS_MODERATION_REPORT,
} from "./keys";

const NOW_MS = 1_700_000_000_000; // fixed epoch ms (2023-11-14T22:13:20Z)
const NOW_S = Math.floor(NOW_MS / 1000); // 1_700_000_000

// ─── ttlEpochSeconds — epoch math, SECONDS, future-dated ──────────────────────

test("ttlEpochSeconds returns whole epoch SECONDS, not milliseconds", () => {
  const ttl = ttlEpochSeconds(30, NOW_MS);
  // Must be ~now+30d in SECONDS. If it were ms it'd be ~1.7e12, not ~1.7e9.
  assert.equal(ttl, NOW_S + 30 * 86400);
  assert.ok(Number.isInteger(ttl), "ttl must be an integer (whole seconds)");
  // Sanity: a ms-scale value would be > 1e12; a seconds-scale value is < 1e11.
  assert.ok(ttl < 1e11, "ttl is on the seconds scale, not the milliseconds scale");
});

test("ttlEpochSeconds is always in the future relative to its `now`", () => {
  const ttl = ttlEpochSeconds(RETENTION_DAYS_18_MONTHS, NOW_MS);
  assert.ok(ttl > NOW_S, "ttl must be strictly after now");
  // 18 months ≈ 548 days.
  assert.equal(ttl, NOW_S + RETENTION_DAYS_18_MONTHS * 86400);
});

test("ttlEpochSeconds defaults `nowMs` to the current clock", () => {
  const before = Math.floor(Date.now() / 1000);
  const ttl = ttlEpochSeconds(1);
  const after = Math.floor(Date.now() / 1000);
  assert.ok(ttl >= before + 86400 && ttl <= after + 86400);
});

test("RETENTION_DAYS_18_MONTHS is ~548 days (18 calendar months)", () => {
  // 18 * 365/12 ≈ 547.5 → rounds to 548.
  assert.equal(RETENTION_DAYS_18_MONTHS, 548);
});

// ─── retentionPolicyFor — the ttl-vs-durable guard table ──────────────────────

// Entities that MUST get a TTL (high-volume, non-compliance, append-only).
const TTL_ENTITIES = [
  "BOOK_ANALYTICS_EVENT",
  "BOOK_OPS_FAILURE",
  "BOOK_USER_SHARE_EVENT",
  // WP-BE-MODERATION-01: moderation evidence expires on an owner-delegated
  // 365-day default (docs/DATA-RETENTION.md), and its locator must expire with it.
  "BOOK_MODERATION_REPORT",
  "BOOK_MODERATION_REPORT_LOOKUP",
] as const;

// Entities that MUST NEVER get a TTL (durable / legal / fraud / compliance).
const DURABLE_ENTITIES = [
  "BOOK_ANALYTICS_SNAPSHOT",
  "BOOK_BILLING_EVENT",
  "BOOK_RISK_EVENT",
  "BOOK_ACCOUNT_STATUS_CHANGE",
  "BOOK_ERASURE_LOG",
  // The webhook idempotency marker owns its own ttl lifecycle in #10; retention
  // (#16) must not stamp/alter it, so retentionPolicyFor reports ttl:false here.
  "BOOK_STRIPE_WEBHOOK_EVENT",
  // WP-BE-MODERATION-01: a safety block must never silently lapse. It is removed
  // only by an explicit unblock or by the blocker's account erasure.
  "BOOK_USER_BLOCK",
] as const;

for (const entity of TTL_ENTITIES) {
  test(`retentionPolicyFor(${entity}) → ttl:true with a positive retention period`, () => {
    const policy = retentionPolicyFor(entity);
    assert.equal(policy.ttl, true, `${entity} must be TTL'd`);
    assert.ok(
      typeof policy.retentionDays === "number" && policy.retentionDays > 0,
      `${entity} must declare a positive retentionDays`,
    );
    assert.ok(policy.reason.length > 0);
  });
}

for (const entity of DURABLE_ENTITIES) {
  test(`retentionPolicyFor(${entity}) → ttl:false (durable/compliance, never expires)`, () => {
    const policy = retentionPolicyFor(entity);
    assert.equal(policy.ttl, false, `${entity} MUST NOT be TTL'd — it is a compliance/durable class`);
    assert.equal(policy.retentionDays, undefined, `${entity} must not declare a retention period`);
  });
}

test("the snapshot is durable while the analytics EVENT is ttl'd (the core distinction)", () => {
  assert.equal(retentionPolicyFor("BOOK_ANALYTICS_SNAPSHOT").ttl, false);
  assert.equal(retentionPolicyFor("BOOK_ANALYTICS_EVENT").ttl, true);
});

test("a class #16 doesn't manage returns ttl:false (fail-safe: #16 never silently expires it)", () => {
  const policy = retentionPolicyFor("BOOK_SOME_FUTURE_DURABLE_THING");
  assert.equal(policy.ttl, false);
  assert.equal(policy.retentionDays, undefined);
});

test("ephemeral operational classes are OUT of #16 scope (they set their own ttl at their writer)", () => {
  // C8: retentionPolicyFor governs the #16 durable-vs-event decision only. A
  // short-lived counter like BOOK_EXPORT_COUNT carries its OWN 3-day ttl set by
  // enforceDailyUserLimit — so #16 reports ttl:false here (it doesn't stamp it),
  // which is NOT a contradiction: ttl:false means "not stamped by #16", not
  // "durable forever". Pinned so this isn't re-filed as a mismatch.
  const policy = retentionPolicyFor("BOOK_EXPORT_COUNT");
  assert.equal(policy.ttl, false, "#16 does not stamp the rate-limit counter");
  assert.equal(policy.retentionDays, undefined);
  assert.match(policy.reason, /not managed by #16/);
});

// ─── WP-BE-MODERATION-01 — the safety classes, pinned precisely ───────────────

// The fail-safe `default:` branch of retentionPolicyFor ALSO returns
// {ttl:false, retentionDays:undefined}. A ttl:false assertion alone therefore
// cannot tell an explicit `case` apart from a class nobody classified — so
// deleting the BOOK_USER_BLOCK or BOOK_MODERATION_REPORT_COUNT case would be a
// silent no-op under the suite. Each safety entity is pinned by its REASON
// being distinct from the default one, which breaks the moment its case goes.
const DEFAULT_UNCLASSIFIED_REASON = retentionPolicyFor(
  "BOOK_ENTITY_THAT_MUST_NEVER_BE_CLASSIFIED_ZZZ",
).reason;

test("every WP-BE-MODERATION-01 entity is classified by an EXPLICIT case, not the fail-safe default", () => {
  for (const entity of [
    "BOOK_USER_BLOCK",
    "BOOK_MODERATION_REPORT",
    "BOOK_MODERATION_REPORT_LOOKUP",
    "BOOK_MODERATION_REPORT_COUNT",
  ]) {
    const policy = retentionPolicyFor(entity);
    assert.notEqual(
      policy.reason,
      DEFAULT_UNCLASSIFIED_REASON,
      `${entity} must be classified by its own case in retentionPolicyFor — it is currently falling through to the unclassified default, so its policy is unpinned`,
    );
    assert.ok(policy.reason.length > 0);
  }
});

test("moderation reports and their locator expire on the SAME 365-day schedule", () => {
  const report = retentionPolicyFor("BOOK_MODERATION_REPORT");
  const lookup = retentionPolicyFor("BOOK_MODERATION_REPORT_LOOKUP");
  assert.equal(report.retentionDays, RETENTION_DAYS_MODERATION_REPORT);
  assert.equal(RETENTION_DAYS_MODERATION_REPORT, 365);
  assert.equal(
    lookup.retentionDays,
    report.retentionDays,
    "a locator that outlives its report points at nothing; they must share a period",
  );
});

test("a block is durable while a moderation report expires (the safety distinction)", () => {
  // A block protects the person who placed it for as long as they keep it; the
  // report is evidence with a retention period. Flipping either is a policy
  // change, not an implementation detail.
  const block = retentionPolicyFor("BOOK_USER_BLOCK");
  assert.equal(block.ttl, false);
  assert.equal(block.retentionDays, undefined);
  // ttl:false + retentionDays:undefined is also what the fail-safe default
  // returns, so pin the explicit case by its reason text as well.
  assert.notEqual(block.reason, DEFAULT_UNCLASSIFIED_REASON);
  assert.match(block.reason, /never silently lapse/);
  assert.equal(retentionPolicyFor("BOOK_MODERATION_REPORT").ttl, true);
});

test("the daily report counter is an ephemeral operational key, out of #16 scope", () => {
  // Same class as BOOK_EXPORT_COUNT: enforceDailyUserLimit sets its own 3-day
  // ttl at the writer, so #16 reporting ttl:false is "not stamped here", not
  // "durable forever".
  const policy = retentionPolicyFor("BOOK_MODERATION_REPORT_COUNT");
  assert.equal(policy.ttl, false);
  assert.equal(policy.retentionDays, undefined);
  assert.match(policy.reason, /not managed by #16/);
  // /not managed by #16/ matches the fail-safe default reason too, so this
  // entity's explicit case is pinned by the parts only that case says.
  assert.notEqual(policy.reason, DEFAULT_UNCLASSIFIED_REASON);
  assert.match(policy.reason, /moderation-report counter/);
  assert.match(policy.reason, /enforceDailyUserLimit/);
});
