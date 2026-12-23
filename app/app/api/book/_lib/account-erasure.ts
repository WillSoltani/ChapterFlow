import "server-only";

import {
  DeleteCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  ListUsersCommand,
  AdminDeleteUserCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { ddbDoc } from "@/app/app/api/_lib/aws";
import { getServerEnv } from "@/app/app/api/_lib/server-env";
import { getCognitoClient } from "./cognito-admin";
import {
  bookUserPk,
  entitlementSk,
  pairActiveSk,
  quizAttemptPkFromQuizStateSk,
  stripeCustomerPk,
  stripeCustomerSk,
  trialEndingEmailPk,
  pairInvitePk,
  pairInviteSk,
  erasureLogPk,
  erasureLogSk,
  accountStatusSk,
  nowIso,
} from "./keys";
import {
  targetKeysFromUserItems,
  isErasurePointerEntity,
  mainPartitionKeysAfterPointerCleanup,
  scenarioTargetsFromUserItems,
} from "./erasure-pointers-core";
import { hashErasureSubject } from "./erasure-audit-core";
import { batchDeleteKeys, type DdbKey } from "./ddb-batch-delete";
import { getStripeClient } from "./stripe-service";
import { setAccountStatus } from "./repo";
import { recordOpsFailure } from "./ops-failure-repo";
import { putOpsMetric } from "./cloudwatch-metrics";
import { eraseUserGreetingAudio } from "./erasure-greeting-audio";
import { revokeAppleIdentityOnDelete } from "./apple-auth";
import type { AppleRevokeOutcome } from "./apple-auth-core";
import { APPLE_IDENTITY_SK } from "./apple-token-store";
import { logger } from "@/lib/logging/logger";

/** Outcome of a per-store erasure step. */
type StepOutcome = "deleted" | "skipped" | "failed";

export type ErasureResult = {
  userId: string;
  erasedAt: string;
  erasedBy: string;
  mainItemsDeleted: number;
  quizAttemptPartitions: number;
  quizAttemptItemsDeleted: number;
  analyticsItemsDeleted: number;
  pairInviteItemsDeleted: number;
  /** Externally-keyed items (risk/referral/pair/Apple) deleted via pointers. */
  pointerTargetItemsDeleted: number;
  /** Copies of the user's scenarios outside their partition, published ones included. */
  scenarioItemsDeleted: number;
  /** Spoken-name greeting clips in the content bucket, every stored version. */
  greetingAudio: StepOutcome;
  stripeCustomer: StepOutcome;
  cognitoUser: StepOutcome;
  /** Items that survived the last pass — they were NOT deleted. */
  unprocessedItems: number;
  /** True if any step failed or left undeleted items. The erasure was incomplete. */
  partial: boolean;
  /** Things a full erasure could not reach automatically — for the operator. */
  residualWarnings: string[];
};

export type EraseOptions = {
  /**
   * Epoch milliseconds after which no further delete batch is started. What is
   * left is reported as partial; running the erasure again continues from there.
   */
  deadlineAtMs?: number;
  /**
   * The outcome when the caller has already tried to revoke the user's Apple
   * token in this request. Leave it out and the erasure tries itself.
   */
  appleRevoke?: AppleRevokeOutcome["status"];
};

/** How many outside partitions are read and emptied at the same time. */
const OUTSIDE_PARTITION_CONCURRENCY = 8;

/** Stripe's client waits 80 seconds by default, longer than a request may run. */
export const STRIPE_REQUEST_LIMITS = { timeout: 8_000, maxNetworkRetries: 1 };

const TIME_LIMIT_PROBLEM =
  "The time limit was reached before every record was deleted. Run the erasure again to finish.";

/**
 * A name for the permanent audit and the logs. Never the message: it can quote a
 * key, and keys hold the user id.
 */
function errorName(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown } | null;
  const name = typeof e?.code === "string" ? e.code : e?.name;
  return typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : "unknown";
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Query EVERY item under a single partition key (handles pagination). */
async function queryAllItems(
  tableName: string,
  pk: string,
  ownedBy?: string
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddbDoc.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": pk, ...(ownedBy ? { ":userId": ownedBy } : {}) },
        ...(ownedBy ? { FilterExpression: "userId = :userId" } : {}),
        ConsistentRead: true,
        ExclusiveStartKey,
      })
    );
    for (const it of res.Items ?? []) items.push(it);
    ExclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (ExclusiveStartKey);
  return items;
}

function asKeys(items: Record<string, unknown>[]): DdbKey[] {
  return items
    .filter((it) => typeof it.PK === "string" && typeof it.SK === "string")
    .map((it) => ({ PK: it.PK as string, SK: it.SK as string }));
}

/** Run `step` for every entry, at most `limit` at a time. */
async function forEachLimited<T>(
  entries: readonly T[],
  limit: number,
  step: (entry: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < entries.length) await step(entries[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(limit, entries.length) }, worker));
}

/**
 * Derive the quiz-attempt partitions for a user from their QUIZSTATE# items.
 * Reconstruction (greedy bookId capture, exact `quizAttemptPk` rebuild) lives in
 * the shared `quizAttemptPkFromQuizStateSk` helper (keys.ts) — the SAME parse the
 * per-book reset uses — so the two can never drift.
 */
function quizAttemptPksFromUserItems(userId: string, items: Record<string, unknown>[]): string[] {
  const pks = new Set<string>();
  for (const it of items) {
    const sk = typeof it.SK === "string" ? it.SK : "";
    const attemptPk = quizAttemptPkFromQuizStateSk(userId, sk);
    if (attemptPk) pks.add(attemptPk);
  }
  return [...pks];
}

/** Pair-invite reverse-index items (keyed by code) referenced from the user partition. */
function pairInviteKeysFromUserItems(items: Record<string, unknown>[]): DdbKey[] {
  const codes = new Set<string>();
  for (const it of items) {
    // Harvest ONLY genuine pair-invite codes. Two classes of user-partition items
    // also carry an `inviteCode` and must be skipped, or they synthesize a
    // spurious no-op pairInvitePk(<wrong code>) delete:
    //   - #4a reverse-pointers (handled by the pointer path, targetKeysFromUserItems), and
    //   - the referral PROFILE/CLAIM items, whose `inviteCode` is a REFERRAL code.
    // (In practice no non-pointer item carries a pair code today — createPairInvite
    // writes the keyed BOOK_PAIR_INVITE record + a pointer, never a partition item
    // with the code — so this harvest is effectively empty; the explicit skips
    // keep it correct and drift-proof if a pair code ever lands here.)
    if (isErasurePointerEntity(it.entity)) continue;
    if (it.entity === "BOOK_USER_REFERRAL_PROFILE" || it.entity === "BOOK_USER_REFERRAL_CLAIM") continue;
    if (typeof it.inviteCode === "string" && it.inviteCode.trim()) codes.add(it.inviteCode.trim());
  }
  return [...codes].map((code) => ({ PK: pairInvitePk(code), SK: pairInviteSk() }));
}

/** Running totals over every pass of one erasure. */
type Counts = {
  mainItemsDeleted: number;
  quizAttemptPartitions: number;
  quizAttemptItemsDeleted: number;
  pairInviteItemsDeleted: number;
  pointerTargetItemsDeleted: number;
  scenarioItemsDeleted: number;
};

type SweepContext = {
  tableName: string;
  userId: string;
  counts: Counts;
  shouldStop: () => boolean;
  deleteStripeCustomer: (stripeCustomerId: string) => Promise<StepOutcome>;
  revokeAppleToken: () => Promise<"done" | "failed">;
};

type SweepOutcome = {
  /** Why rows are left. Empty when nothing but the account status row remains. */
  problems: string[];
  unprocessedItems: number;
  /** Rows kept on purpose so a repeat can finish an outside service. */
  retainedSks: ReadonlySet<string>;
};

/**
 * One pass over the user's records in the app table.
 *
 * The user's own partition is what leads to everything stored elsewhere, so the
 * order is fixed: read the partition, delete every outside record it leads to,
 * and only when ALL of those are gone delete the partition. A pass that fails or
 * stops anywhere leaves the rows a repeat needs. A Stripe or Apple failure keeps
 * only the one row that names the customer or holds the token; everything else
 * still goes.
 */
async function sweepUserRecords(ctx: SweepContext): Promise<SweepOutcome> {
  const { tableName, userId, counts, shouldStop } = ctx;
  const problems: string[] = [];
  const retainedSks = new Set<string>();
  let unprocessedItems = 0;
  let outsideComplete = true;

  let items: Record<string, unknown>[];
  try {
    items = await queryAllItems(tableName, bookUserPk(userId));
  } catch (e) {
    return {
      problems: [`Main partition inventory failed: ${errorName(e)}`],
      unprocessedItems,
      retainedSks,
    };
  }

  /** Delete outside records; anything that stays keeps the user's rows too. */
  const removeOutside = async (label: string, readKeys: () => DdbKey[] | Promise<DdbKey[]>) => {
    try {
      if (shouldStop()) {
        outsideComplete = false;
        return 0;
      }
      const keys = await readKeys();
      if (!keys.length) return 0;
      const r = await batchDeleteKeys(tableName, keys, shouldStop);
      if (r.unprocessed) {
        outsideComplete = false;
        unprocessedItems += r.unprocessed;
        problems.push(`${r.unprocessed} ${label} item(s) were NOT deleted.`);
      }
      return r.deleted;
    } catch (e) {
      outsideComplete = false;
      problems.push(`Deleting ${label} items failed: ${errorName(e)}`);
      return 0;
    }
  };

  // 1. Outside records, in no particular order.
  const quizPks = quizAttemptPksFromUserItems(userId, items);
  counts.quizAttemptPartitions = Math.max(counts.quizAttemptPartitions, quizPks.length);
  await forEachLimited(quizPks, OUTSIDE_PARTITION_CONCURRENCY, async (pk) => {
    counts.quizAttemptItemsDeleted += await removeOutside("quiz-attempt", async () =>
      asKeys(await queryAllItems(tableName, pk))
    );
  });

  counts.pairInviteItemsDeleted += await removeOutside("pair-invite", () =>
    pairInviteKeysFromUserItems(items)
  );
  // Risk/fraud events (device/network fingerprint keys), referral-code and
  // pair-invite reverse indexes and Apple purchase maps, reconstructed
  // byte-exactly from the reverse pointers in the user partition (#4a).
  counts.pointerTargetItemsDeleted += await removeOutside("pointer-referenced", () =>
    targetKeysFromUserItems(items)
  );

  // Scenarios: other readers see the published ones, so these are the copies
  // that matter most.
  const scenarios = scenarioTargetsFromUserItems(items);
  await forEachLimited(
    scenarios.publishedPartitions,
    OUTSIDE_PARTITION_CONCURRENCY,
    async (pk) => {
      counts.scenarioItemsDeleted += await removeOutside("published scenario", async () =>
        asKeys(await queryAllItems(tableName, pk, userId))
      );
    }
  );
  counts.scenarioItemsDeleted += await removeOutside(
    "scenario lookup or queue",
    () => scenarios.keys
  );

  // A reading partner still holds this user in their single partner slot, which
  // would block a new partner and keep nudges coming here. Conditional, because
  // the partner may have paired with somebody else since.
  const partnerId = items.find((it) => it.SK === pairActiveSk())?.partnerId;
  if (typeof partnerId === "string" && partnerId && shouldStop()) {
    outsideComplete = false;
  } else if (typeof partnerId === "string" && partnerId) {
    try {
      await ddbDoc.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { PK: bookUserPk(partnerId), SK: pairActiveSk() },
          ConditionExpression: "partnerId = :userId",
          ExpressionAttributeValues: { ":userId": userId },
        })
      );
    } catch (e) {
      if (errorName(e) !== "ConditionalCheckFailedException") {
        outsideComplete = false;
        problems.push(`Releasing the reading partner failed: ${errorName(e)}`);
      }
    }
  }

  // 2. Outside services. Each is reachable through one row only.
  const stripeCustomerId = items.find((it) => it.SK === entitlementSk())?.stripeCustomerId;
  if (typeof stripeCustomerId === "string" && stripeCustomerId) {
    const outcome = await ctx.deleteStripeCustomer(stripeCustomerId);
    if (outcome === "failed") {
      // The reverse map stays as well: billing events for a customer that still
      // exists must keep finding this account.
      retainedSks.add(entitlementSk());
      problems.push("The Stripe customer could not be deleted — see ops failures.");
    } else {
      await removeOutside("Stripe-customer", async () => [
        { PK: stripeCustomerPk(stripeCustomerId), SK: stripeCustomerSk() },
        ...asKeys(await queryAllItems(tableName, trialEndingEmailPk(stripeCustomerId))),
      ]);
    }
  }
  if (items.some((it) => it.SK === APPLE_IDENTITY_SK && it.appleRefreshToken)) {
    if ((await ctx.revokeAppleToken()) === "failed") {
      retainedSks.add(APPLE_IDENTITY_SK);
      problems.push("The Sign in with Apple token could not be revoked — see ops failures.");
    }
  }

  // 3. The user's own partition, last.
  if (outsideComplete) {
    try {
      const r = await batchDeleteKeys(
        tableName,
        mainPartitionKeysAfterPointerCleanup(items, true, retainedSks),
        shouldStop
      );
      counts.mainItemsDeleted += r.deleted;
      unprocessedItems += r.unprocessed;
      if (r.unprocessed) {
        problems.push(`${r.unprocessed} main-table item(s) were NOT deleted.`);
      }
    } catch (e) {
      problems.push(`Main partition erase failed: ${errorName(e)}`);
    }
  } else {
    problems.push("Main partition retained for retry because outside records are left.");
  }
  if (problems.length && shouldStop()) problems.push(TIME_LIMIT_PROBLEM);
  return { problems, unprocessedItems, retainedSks };
}

/**
 * Permanently erase ALL of a user's data we can reach: the user's main-table
 * partition and every record it leads to (quiz attempts, scenarios including the
 * published ones, risk/referral/invite/purchase records), their analytics
 * partition, every stored version of their spoken-name greeting clips in the
 * content bucket, the Stripe customer (with its reverse map and trial-email
 * marks), and the Cognito user.
 * Irreversible.
 *
 * REPEATABLE. Every step can run again, and `sweepUserRecords` never deletes a
 * row that still leads to something undeleted. So a run that failed, reached
 * `deadlineAtMs` or was cut off part-way is finished by running it again, and two
 * runs at the same time end in the same state.
 *
 * Best-effort on external systems: a failure there is recorded as an ops-failure
 * (and a CloudWatch metric) and reported in the result rather than aborting —
 * partial completion is surfaced via `partial` and `residualWarnings`, never
 * hidden. Returns a summary suitable for an admin audit display.
 */
export async function eraseUserData(
  tableName: string,
  analyticsTable: string | undefined,
  userId: string,
  erasedBy: string,
  opts: EraseOptions = {}
): Promise<ErasureResult> {
  const residualWarnings: string[] = [];
  let partial = false;
  // Mark the erasure incomplete and record why. Used for any step failure.
  const fail = (msg: string) => {
    partial = true;
    residualWarnings.push(msg);
  };
  const shouldStop = () => opts.deadlineAtMs !== undefined && Date.now() >= opts.deadlineAtMs;

  // A minimal deleted-status tombstone closes the race between an in-flight
  // authenticated purchase claim and hard erasure. The atomic Apple claim
  // condition-checks this item; account guards also block already-issued ID
  // tokens after Cognito deletion, and the billing webhook and the reminder job
  // check it before they write. It is the only raw-sub item deliberately
  // retained; a 24-hour TTL is armed only after everything else is gone.
  await setAccountStatus(tableName, userId, "deleted", {
    statusReason: "hard_erasure_in_progress",
    changedBy: erasedBy,
  });

  // The outside services are asked at most once per run, however many passes the
  // table sweep needs.
  let stripeCustomer: StepOutcome = "skipped";
  const deleteStripeCustomer = async (stripeCustomerId: string): Promise<StepOutcome> => {
    if (stripeCustomer !== "skipped") return stripeCustomer;
    try {
      const stripe = await getStripeClient();
      await stripe.customers.del(stripeCustomerId, {}, STRIPE_REQUEST_LIMITS);
      stripeCustomer = "deleted";
    } catch (error) {
      if (errorName(error) === "resource_missing") {
        // Gone already: an earlier run got this far.
        stripeCustomer = "deleted";
      } else {
        stripeCustomer = "failed";
        await recordOpsFailure(tableName, {
          kind: "stripe_customer_delete",
          context: "account_erase",
          userId,
          stripeCustomerId,
          errorCode: (error as { code?: string })?.code,
          errorMessage: errorMessage(error),
        });
      }
    }
    return stripeCustomer;
  };

  let appleRevoke = opts.appleRevoke;
  const revokeAppleToken = async (): Promise<"done" | "failed"> => {
    if (appleRevoke === undefined) {
      const outcome = await revokeAppleIdentityOnDelete(tableName, userId);
      appleRevoke = outcome.status;
      if (outcome.status === "failed") {
        await recordOpsFailure(tableName, {
          kind: "apple_token_revoke",
          context: "account_erase",
          userId,
          errorMessage: outcome.error,
        });
      }
    }
    return appleRevoke === "failed" ? "failed" : "done";
  };

  // 1. The user's records in the app table.
  const counts: Counts = {
    mainItemsDeleted: 0,
    quizAttemptPartitions: 0,
    quizAttemptItemsDeleted: 0,
    pairInviteItemsDeleted: 0,
    pointerTargetItemsDeleted: 0,
    scenarioItemsDeleted: 0,
  };
  const sweepContext: SweepContext = {
    tableName,
    userId,
    counts,
    shouldStop,
    deleteStripeCustomer,
    revokeAppleToken,
  };

  // 2. Analytics partition (snapshot + all events).
  let analyticsItemsDeleted = 0;
  let analyticsUnprocessed = 0;
  const eraseAnalytics = async () => {
    if (!analyticsTable) {
      fail("Analytics table not configured — analytics data was NOT erased.");
      return;
    }
    try {
      const analyticsItems = await queryAllItems(analyticsTable, `USER#${userId}`);
      const r = await batchDeleteKeys(analyticsTable, asKeys(analyticsItems), shouldStop);
      analyticsItemsDeleted = r.deleted;
      analyticsUnprocessed = r.unprocessed;
      if (r.unprocessed) fail(`${r.unprocessed} analytics item(s) were NOT deleted.`);
    } catch (e) {
      fail(`Analytics erase failed: ${errorName(e)}`);
    }
  };

  // 3. Spoken-name greeting clips in the content bucket (every stored version
  //    and delete marker). Never throws and never stops the erasure. The
  //    warning and log line carry the error name only: the audit is permanent
  //    and must not hold the user id, which the clip name contains.
  let greetingAudio: StepOutcome = "failed";
  const eraseGreetingAudio = async () => {
    try {
      const greeting = await eraseUserGreetingAudio(userId);
      greetingAudio = greeting.outcome;
      if (greeting.outcome === "failed") {
        fail(greeting.warning ?? "Spoken-name audio clips were NOT fully removed from storage.");
        logger.error("account_erase_greeting_audio_failed", { errorName: greeting.errorName });
      }
    } catch {
      // The step promises never to throw; guard anyway so a surprise cannot stop
      // an irreversible erasure half-way. The caught error is not reported: its
      // message or name could carry the clip name.
      greetingAudio = "failed";
      fail("Spoken-name audio clips were NOT fully removed from storage (unknown). Run the erasure again to retry.");
      logger.error("account_erase_greeting_audio_failed", { errorName: "unknown" });
    }
  };

  // The three stores do not depend on each other.
  const [firstSweep] = await Promise.all([
    sweepUserRecords(sweepContext),
    eraseAnalytics(),
    eraseGreetingAudio(),
  ]);

  // 4. Cognito user (best-effort). userId is the Cognito `sub`; resolve the
  //    Username via a sub filter, then AdminDeleteUser. The sub is interpolated
  //    into a SCIM filter, so strip anything that isn't valid in a sub
  //    (UUID chars) to prevent filter injection.
  let cognitoUser: StepOutcome = "skipped";
  let cognitoDeletionConfirmed = false;
  const userPoolId = await getServerEnv("COGNITO_USER_POOL_ID");
  if (userPoolId) {
    try {
      const cognito = getCognitoClient();
      const safeSub = userId.replace(/[^\w:.@-]/g, "");
      const listed = await cognito.send(
        new ListUsersCommand({
          UserPoolId: userPoolId,
          Filter: `sub = "${safeSub}"`,
          Limit: 1,
        })
      );
      const username = listed.Users?.[0]?.Username;
      if (username) {
        await cognito
          .send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }))
          .catch((error: unknown) => {
            // A second erasure deleted it between the two calls.
            if (errorName(error) !== "UserNotFoundException") throw error;
          });
        cognitoUser = "deleted";
      } else {
        residualWarnings.push("No matching Cognito user found for this sub (already deleted?).");
      }
      cognitoDeletionConfirmed = true;
    } catch (error) {
      cognitoUser = "failed";
      fail("Cognito user could not be deleted — see ops failures.");
      await recordOpsFailure(tableName, {
        kind: "cognito_delete",
        context: "account_erase",
        userId,
        errorCode: (error as { code?: string })?.code,
        errorMessage: errorMessage(error),
      });
    }
  } else {
    fail("COGNITO_USER_POOL_ID not configured — Cognito user was NOT deleted.");
  }

  // 5. Last pass. A request, webhook or reminder that was already running when
  //    the account closed may have written since the first pass, and anything the
  //    first pass could not delete gets its second chance here. Only what is left
  //    now counts.
  let lastSweep = firstSweep;
  if (!shouldStop()) {
    const left = await queryAllItems(tableName, bookUserPk(userId)).catch(() => null);
    const isExpected = (it: Record<string, unknown>) =>
      it.SK === accountStatusSk() || firstSweep.retainedSks.has(String(it.SK));
    if (left && !left.every(isExpected)) lastSweep = await sweepUserRecords(sweepContext);
  }
  for (const problem of lastSweep.problems) fail(problem);

  // The deleted status may expire only when nothing it protects is left. A
  // surviving Cognito user must never sign back in to a fresh account, and rows
  // that wait for a repeat must stay closed to the reminder job and the billing
  // webhook. Then 24 hours safely covers already-issued tokens and minimizes
  // raw-sub retention.
  if (cognitoDeletionConfirmed && lastSweep.problems.length === 0) {
    try {
      await ddbDoc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: bookUserPk(userId), SK: accountStatusSk() },
          ConditionExpression: "#status = :deleted",
          UpdateExpression:
            "SET #ttl = :ttl, statusReason = :statusReason, updatedAt = :updatedAt",
          ExpressionAttributeNames: {
            "#status": "status",
            "#ttl": "ttl",
          },
          ExpressionAttributeValues: {
            ":deleted": "deleted",
            ":ttl": Math.floor(Date.now() / 1000) + 24 * 60 * 60,
            ":statusReason": "hard_erasure_completed",
            ":updatedAt": nowIso(),
          },
        }),
      );
    } catch (error) {
      // Failure is safe (the no-TTL tombstone remains), but operator follow-up
      // is required to minimize retained identity data.
      fail(`Erasure tombstone TTL could not be armed: ${errorName(error)}`);
    }
  } else {
    residualWarnings.push(
      "Deleted-account security tombstone retained without TTL until the erasure is complete.",
    );
  }

  // Forward-only residual (#4a): externally-keyed records
  // reverse-indexes are now auto-erased via reverse-pointers written at WRITE
  // time — but only for records created AFTER that change deployed. Pre-deploy
  // records have no pointer and remain unreachable without a userId GSI.
  //
  // MODERATION REPORTS are the deliberate exception to that pattern
  // (WP-BE-MODERATION-01, invariant 4). They are keyed outside every user
  // partition and carry NO reverse-pointer ON PURPOSE: a report is evidence held
  // for the safety of the person reported ON, so a reporter must not be able to
  // delete it by erasing their own account. They are retained on their own
  // 365-day TTL under an abuse-prevention basis (docs/DATA-RETENTION.md;
  // owner-delegated default, reversible). Their absence from the pointer set is
  // therefore a decision, not an oversight — do not "fix" it by adding one.
  //
  // BLOCKS need no pointer either, for the opposite reason: they live inside the
  // blocker's own partition and are swept above with the rest of it. A block
  // placed AGAINST this user, however, lives in the OTHER user's partition and
  // survives — it holds only an opaque sub, and it is what keeps that user's
  // block working.
  residualWarnings.push(
    "Externally-keyed risk, referral, pair-invite, and Apple transaction-map records are auto-erased only when a reverse pointer exists; PRE-EXISTING records without one require operator reconciliation."
  );
  residualWarnings.push(
    "Moderation reports filed BY this user are intentionally retained as abuse-prevention evidence (365-day TTL) and were NOT deleted; blocks placed AGAINST this user remain in the other users' partitions as opaque subs."
  );

  const erasedAt = nowIso();

  // #4b — store an HMAC of the sub (not the raw sub) in the audit SK and item, so
  // the permanent audit proves an erasure occurred WITHOUT retaining a durable
  // plaintext identifier for the erased user. Prefer the keyed HMAC
  // (EMAIL_UNSUBSCRIBE_SECRET, reused — no new SSM param); fall back to unkeyed
  // SHA-256 + a residual warning if the secret is absent (never lose the audit).
  const unsubscribeSecret = await getServerEnv("EMAIL_UNSUBSCRIBE_SECRET").catch(() => null);
  const subjectHash = hashErasureSubject(userId, unsubscribeSecret);
  if (!subjectHash.keyed) {
    // Audit-key DOWNGRADE only — the erasure itself fully succeeded. Record a
    // residual warning (surfaced to the admin) but do NOT mark the erasure
    // `partial` or fire the OpsFailure alarm: a missing optional secret must not
    // page the operator on every otherwise-clean erasure (`fail()` would).
    residualWarnings.push(
      "Erasure-audit subject stored as UNKEYED SHA-256 (EMAIL_UNSUBSCRIBE_SECRET absent) — configure the secret for a keyed HMAC."
    );
  }

  const result: ErasureResult = {
    userId,
    erasedAt,
    erasedBy,
    ...counts,
    analyticsItemsDeleted,
    greetingAudio,
    stripeCustomer,
    cognitoUser,
    unprocessedItems: lastSweep.unprocessedItems + analyticsUnprocessed,
    partial,
    residualWarnings,
  };

  // Permanent erasure audit, written OUTSIDE the (now-deleted) user partition.
  // Reached even when a step above failed, so a partial erasure is still logged.
  // The raw `userId` is deliberately OMITTED from the persisted item; only the
  // hash identifies the subject (the SK uses the hash too). `erasedBy` (the
  // ADMIN/actor sub or "self") is retained — that is the accountable operator,
  // not the erased subject.
  try {
    const { userId: _erasedSubjectSub, ...auditRest } = result;
    void _erasedSubjectSub;
    await ddbDoc.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          // no TTL — retained for legal/fraud/compliance (permanent GDPR erasure audit)
          PK: erasureLogPk(),
          SK: erasureLogSk(erasedAt, subjectHash.hash),
          entity: "BOOK_ERASURE_LOG",
          subjectHash: subjectHash.hash,
          subjectHashAlgorithm: subjectHash.algorithm,
          ...auditRest,
        },
      })
    );
  } catch (error) {
    logger.error("erasure_audit_write_failed", { subjectHash: subjectHash.hash, message: errorMessage(error) });
  }

  // A partial erasure is an operational condition that needs follow-up — page it.
  if (partial) await putOpsMetric("OpsFailure", 1, { context: "account_erase_partial" });

  return result;
}
