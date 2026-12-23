import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRiskEventPointer,
  buildReferralCodePointer,
  buildPairInvitePointer,
  buildAppleTransactionPointer,
  targetKeyFromPointer,
  targetKeysFromUserItems,
  scenarioTargetsFromUserItems,
  mainPartitionKeysAfterPointerCleanup,
  isErasurePointerEntity,
} from "./erasure-pointers-core";
import {
  blockedUserSk,
  moderationReportQueuePk,
  moderationReportQueueSk,
  bookUserPk,
  riskEventPk,
  riskEventSk,
  referralCodePk,
  referralCodeSk,
  pairInvitePk,
  pairInviteSk,
  appleOriginalTransactionPk,
  appleOriginalTransactionSk,
  approvedScenarioPk,
  scenarioLookupPk,
  scenarioLookupSk,
  scenarioModerationPk,
  scenarioModerationSk,
  scenarioRefFromSubmissionSk,
  scenarioSubmissionSk,
} from "./keys";

const USER = "user-sub-123";

// ─── Byte-exact target reconstruction (the load-bearing guarantee) ────────────
//
// The pointer's targetPK/targetSK MUST equal the keys the writers actually use,
// reconstructed via the same keys.ts builders. If these drift, account-erasure
// would delete the wrong key (or nothing) and silently leave PII behind.

test("risk-event pointer: target key == riskEventPk/Sk used by recordRiskEvent", () => {
  const input = {
    userId: USER,
    scope: "device",
    fingerprint: "fp-abcdef",
    createdAt: "2026-06-24T12:34:56.789Z",
    eventType: "free_unlock_granted",
  };
  const ptr = buildRiskEventPointer(input);

  // Pointer lives in the USER partition (so the sweep deletes it).
  assert.equal(ptr.PK, bookUserPk(USER));
  assert.equal(ptr.entity, "BOOK_RISK_EVENT_POINTER");

  // Target reconstructs the EXACT key recordRiskEvent writes.
  assert.equal(ptr.targetPK, riskEventPk(input.scope, input.fingerprint));
  assert.equal(ptr.targetSK, riskEventSk(input.createdAt, input.eventType, input.userId));

  // And targetKeyFromPointer round-trips it.
  assert.deepEqual(targetKeyFromPointer(ptr), {
    PK: riskEventPk(input.scope, input.fingerprint),
    SK: riskEventSk(input.createdAt, input.eventType, input.userId),
  });
});

test("risk-event scope is uppercased in PK exactly as riskEventPk does", () => {
  const ptr = buildRiskEventPointer({
    userId: USER,
    scope: "network_ua",
    fingerprint: "fp",
    createdAt: "2026-01-01T00:00:00.000Z",
    eventType: "onboarding_completed",
  });
  assert.equal(ptr.targetPK, riskEventPk("network_ua", "fp"));
  assert.ok(ptr.targetPK.includes("NETWORK_UA"));
});

test("referral-code pointer: target key == referralCodePk/Sk", () => {
  const code = "cf-abc-123"; // mixed case to exercise uppercasing
  const ptr = buildReferralCodePointer(USER, code);
  assert.equal(ptr.PK, bookUserPk(USER));
  assert.equal(ptr.targetPK, referralCodePk(code));
  assert.equal(ptr.targetSK, referralCodeSk());
  assert.deepEqual(targetKeyFromPointer(ptr), {
    PK: referralCodePk(code),
    SK: referralCodeSk(),
  });
});

test("pair-invite pointer: target key == pairInvitePk/Sk", () => {
  const code = "GHJKLMNP";
  const ptr = buildPairInvitePointer(USER, code);
  assert.equal(ptr.PK, bookUserPk(USER));
  assert.equal(ptr.targetPK, pairInvitePk(code));
  assert.equal(ptr.targetSK, pairInviteSk());
  assert.deepEqual(targetKeyFromPointer(ptr), {
    PK: pairInvitePk(code),
    SK: pairInviteSk(),
  });
});

test("Apple transaction pointer reaches the externally keyed ownership map", () => {
  const originalTransactionId = "1000000987654321";
  const ptr = buildAppleTransactionPointer(USER, originalTransactionId);
  assert.equal(ptr.PK, bookUserPk(USER));
  assert.equal(ptr.entity, "BOOK_APPLE_TXN_POINTER");
  assert.deepEqual(targetKeyFromPointer(ptr), {
    PK: appleOriginalTransactionPk(originalTransactionId),
    SK: appleOriginalTransactionSk(),
  });
});

test("Sandbox Apple pointer is isolated and remains reachable by erasure", () => {
  const originalTransactionId = "1000000987654321";
  const ptr = buildAppleTransactionPointer(
    USER,
    originalTransactionId,
    "TestFlightSandbox",
  );
  assert.equal(ptr.appleStorageLane, "TestFlightSandbox");
  assert.deepEqual(targetKeyFromPointer(ptr), {
    PK: appleOriginalTransactionPk(
      originalTransactionId,
      "TestFlightSandbox",
    ),
    SK: appleOriginalTransactionSk(),
  });
  assert.notEqual(
    ptr.targetPK,
    appleOriginalTransactionPk(originalTransactionId, "Primary"),
  );
});

// ─── targetKeyFromPointer / targetKeysFromUserItems behavior ──────────────────

test("non-pointer items yield no target", () => {
  assert.equal(targetKeyFromPointer({ entity: "BOOK_USER_PAIR", PK: "x", SK: "y" }), null);
  assert.equal(targetKeyFromPointer({ entity: "BOOK_PROGRESS" }), null);
  assert.equal(targetKeyFromPointer({}), null);
});

test("pointer with missing targetPK/targetSK is ignored (no malformed delete)", () => {
  assert.equal(targetKeyFromPointer({ entity: "BOOK_RISK_EVENT_POINTER" }), null);
  assert.equal(
    targetKeyFromPointer({ entity: "BOOK_RISK_EVENT_POINTER", targetPK: 42, targetSK: "x" }),
    null,
  );
});

test("targetKeysFromUserItems collects all pointer targets and dedupes", () => {
  const ptrA = buildRiskEventPointer({
    userId: USER,
    scope: "device",
    fingerprint: "fp1",
    createdAt: "2026-06-24T00:00:00.000Z",
    eventType: "free_unlock_granted",
  });
  const ptrB = buildReferralCodePointer(USER, "CODE1");
  const ptrC = buildPairInvitePointer(USER, "INVITE1");
  const ptrD = buildAppleTransactionPointer(USER, "1000000987654321");
  const noise = { entity: "BOOK_PROGRESS", PK: bookUserPk(USER), SK: "PROGRESS#x" };

  const keys = targetKeysFromUserItems([ptrA, ptrB, ptrC, ptrD, noise, { ...ptrA }]);
  assert.equal(keys.length, 4, "duplicate ptrA collapsed");
  assert.ok(keys.some((k) => k.PK === ptrA.targetPK && k.SK === ptrA.targetSK));
  assert.ok(keys.some((k) => k.PK === ptrB.targetPK && k.SK === ptrB.targetSK));
  assert.ok(keys.some((k) => k.PK === ptrC.targetPK && k.SK === ptrC.targetSK));
  assert.ok(keys.some((k) => k.PK === ptrD.targetPK && k.SK === ptrD.targetSK));
});

test("main-partition keys are retained until pointer targets are confirmed gone", () => {
  const pointer = buildAppleTransactionPointer(USER, "1000000987654321");
  const progress = {
    PK: bookUserPk(USER),
    SK: "PROGRESS#book#chapter",
    entity: "BOOK_PROGRESS",
  };
  const tombstone = {
    PK: bookUserPk(USER),
    SK: "ACCOUNT_STATUS",
    entity: "BOOK_ACCOUNT_STATUS",
    status: "deleted",
  };
  assert.deepEqual(
    mainPartitionKeysAfterPointerCleanup(
      [pointer, progress, tombstone],
      false,
    ),
    [],
    "failed target cleanup preserves both pointer and personal rows for retry",
  );
  assert.deepEqual(
    mainPartitionKeysAfterPointerCleanup([pointer, progress, tombstone], true),
    [
      { PK: pointer.PK, SK: pointer.SK },
      { PK: progress.PK, SK: progress.SK },
    ],
    "successful target cleanup deletes pointers/data but retains tombstone",
  );
});

// ─── isErasurePointerEntity (C7 — single source of truth for pointer entities) ─

test("isErasurePointerEntity recognizes every pointer entity and rejects others", () => {
  assert.equal(isErasurePointerEntity("BOOK_RISK_EVENT_POINTER"), true);
  assert.equal(isErasurePointerEntity("BOOK_REFERRAL_CODE_POINTER"), true);
  assert.equal(isErasurePointerEntity("BOOK_PAIR_INVITE_POINTER"), true);
  assert.equal(isErasurePointerEntity("BOOK_APPLE_TXN_POINTER"), true);
  // A real pair invite / referral item (non-pointer) and noise must be rejected,
  // so the legacy inviteCode harvest does NOT skip genuine legacy items.
  assert.equal(isErasurePointerEntity("BOOK_USER_PAIR"), false);
  assert.equal(isErasurePointerEntity("BOOK_PROGRESS"), false);
  assert.equal(isErasurePointerEntity(undefined), false);
  assert.equal(isErasurePointerEntity(42), false);
});

test("the built pointers all report as pointer entities (keeps the harvest skip in sync)", () => {
  assert.equal(isErasurePointerEntity(buildRiskEventPointer({
    userId: USER, scope: "device", fingerprint: "fp", createdAt: "2026-01-01T00:00:00Z", eventType: "signup",
  }).entity), true);
  assert.equal(isErasurePointerEntity(buildReferralCodePointer(USER, "CODE1").entity), true);
  assert.equal(isErasurePointerEntity(buildPairInvitePointer(USER, "INVITE1").entity), true);
  assert.equal(
    isErasurePointerEntity(
      buildAppleTransactionPointer(USER, "1000000987654321").entity,
    ),
    true,
  );
});

// ─── WP-BE-MODERATION-01 — safety records vs. erasure (invariant 4) ───────────

test("a blocker's OWN block rows are swept by the user-partition erasure, with no pointer", () => {
  // Blocks live at bookUserPk(blocker) / BLOCK#<blocked>, so the wholesale
  // partition sweep reaches them. This is the whole reason the row is keyed
  // that way; if it ever moved outside the partition it would need a
  // reverse-pointer, and this test is what would catch the move.
  const blockRow = {
    PK: bookUserPk("blocker-1"),
    SK: blockedUserSk("blocked-1"),
    entity: "BOOK_USER_BLOCK",
    blockedUserId: "blocked-1",
  };
  const progress = { PK: bookUserPk("blocker-1"), SK: "PROGRESS#book-1" };

  const swept = mainPartitionKeysAfterPointerCleanup([blockRow, progress], true);
  assert.ok(
    swept.some((key) => key.PK === blockRow.PK && key.SK === blockRow.SK),
    "erasing an account must delete the blocks that account placed",
  );

  // …and it is NOT a pointer entity, so it must not be mistaken for one and
  // have a phantom external target reconstructed from it.
  assert.equal(isErasurePointerEntity(blockRow.entity), false);
  assert.deepEqual(targetKeysFromUserItems([blockRow]), []);
});

test("a block row placed AGAINST an erased user survives — it holds only an opaque sub", () => {
  // Invariant 7, made explicit: A blocks B, then B erases their account. The
  // row lives in A's partition, so B's erasure cannot reach it and does not try
  // to. What remains is an opaque Cognito sub in A's own block list, which is
  // exactly what keeps A's block working. Disclosed in docs/MODERATION.md.
  const rowInOtherUsersPartition = {
    PK: bookUserPk("blocker-1"),
    SK: blockedUserSk("erased-user"),
    entity: "BOOK_USER_BLOCK",
  };
  const erasedUsersPartition = mainPartitionKeysAfterPointerCleanup(
    [{ PK: bookUserPk("erased-user"), SK: "PROGRESS#book-1" }],
    true,
  );
  assert.equal(
    erasedUsersPartition.some((key) => key.SK === rowInOtherUsersPartition.SK),
    false,
    "the erased user's sweep cannot (and must not) reach another user's block list",
  );
});

test("a moderation report is NOT reachable from the reporter's partition sweep", () => {
  // Reports are keyed outside every user partition and carry no reverse-pointer,
  // ON PURPOSE: a reporter must not be able to delete the evidence against
  // someone by erasing their own account. Retention is the report's own 365-day
  // TTL instead (docs/DATA-RETENTION.md).
  const queueRow = {
    PK: moderationReportQueuePk("received"),
    SK: moderationReportQueueSk("2026-01-01T00:00:00.000Z", "report-1"),
    entity: "BOOK_MODERATION_REPORT",
    reporterUserId: "reporter-1",
  };
  const reporterPartition = [{ PK: bookUserPk("reporter-1"), SK: "PROFILE" }];

  assert.deepEqual(
    targetKeysFromUserItems(reporterPartition),
    [],
    "no pointer to a report may exist in the reporter's partition",
  );
  assert.equal(
    mainPartitionKeysAfterPointerCleanup(reporterPartition, true).some(
      (key) => key.PK === queueRow.PK,
    ),
    false,
  );
  assert.equal(isErasurePointerEntity(queueRow.entity), false);
});

// ─── Scenario submissions ────────────────────────────────────────────────────

test("a submission key gives back its book, chapter and id, and no other key does", () => {
  for (const ref of [
    { bookId: "deep-work", chapterNumber: 3, submissionId: "abc-123" },
    { bookId: "a#b", chapterNumber: 120, submissionId: "x" },
  ]) {
    const sk = scenarioSubmissionSk(ref.bookId, ref.chapterNumber, ref.submissionId);
    assert.deepEqual(scenarioRefFromSubmissionSk(sk), ref);
  }
  for (const sk of ["PROFILE", "PROGRESS#deep-work", "SCENARIO#deep-work", "SCENARIO#deep-work#x#id", ""]) {
    assert.equal(scenarioRefFromSubmissionSk(sk), null, sk);
  }
});

test("scenario submissions lead to every copy outside the user's partition", () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const row = (id: string, chapter: number, extra = {}) => ({
    PK: bookUserPk(USER),
    SK: scenarioSubmissionSk("deep-work", chapter, id),
    ...extra,
  });
  const targets = scenarioTargetsFromUserItems([
    row("one", 1, { createdAt }),
    row("two", 1),
    row("three", 2, { createdAt }),
    { PK: bookUserPk(USER), SK: "PROFILE" },
  ]);
  assert.deepEqual(targets.publishedPartitions, [approvedScenarioPk("deep-work", 1), approvedScenarioPk("deep-work", 2)]);
  assert.deepEqual(targets.keys, [
    { PK: scenarioLookupPk("one"), SK: scenarioLookupSk() },
    { PK: scenarioModerationPk("PENDING"), SK: scenarioModerationSk(createdAt, "one") },
    { PK: scenarioLookupPk("two"), SK: scenarioLookupSk() },
    { PK: scenarioLookupPk("three"), SK: scenarioLookupSk() },
    { PK: scenarioModerationPk("PENDING"), SK: scenarioModerationSk(createdAt, "three") },
  ]);
});

test("a row an outside service still needs is kept even when every target is gone", () => {
  const rows = ["PROFILE", "ENTITLEMENT"].map((SK) => ({ PK: bookUserPk(USER), SK }));
  assert.deepEqual(
    mainPartitionKeysAfterPointerCleanup(rows, true, new Set(["ENTITLEMENT"])).map((key) => key.SK),
    ["PROFILE"],
  );
});
