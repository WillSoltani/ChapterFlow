# Account Lifecycle & Privacy

How ChapterFlow handles account **deactivation**, **deletion**, **data export**, and **complete erasure**, plus the operational alerting around them. Scope is the web app (`app/`, `infra/`).

## Status model

Each user has one account-status item in the main table:

- `PK = BOOKUSER#<userId>`, `SK = ACCOUNT_STATUS`
- `status ∈ { active | deactivated | deleted }` (`AccountStatus` in `app/app/api/book/_lib/types.ts`)
- Read/write via `getAccountStatus` / `setAccountStatus` (`repo.ts`). No record == `active`.

Every transition also appends an **immutable audit row** (`setAccountStatus` writes it best-effort):

- `PK = BOOKUSER#<userId>`, `SK = ACCOUNTSTATUSCHANGE#<iso>`, `entity = BOOK_ACCOUNT_STATUS_CHANGE`
- fields: `status`, `previousStatus`, `changedAt`, `changedBy` (`"self"` | `"admin:<id>"` | `"system"`), `reason`
- listed newest-first by `listAccountStatusChanges`.

## Enforcement (the important part)

`requireUser()` (`app/app/api/_lib/auth.ts`) only proves the Cognito token is valid — it does **not** know the account status. Status is enforced by **`requireActiveBookUser()`** (`app/app/api/book/_lib/account-guard.ts`):

- `deleted` → throws `BookApiError(403, "account_deleted")`.
- `deactivated` → **auto-reactivates** (a valid token means the user signed back in) then proceeds. Consistent with the page guard `app/_lib/require-dashboard-access.ts`.
- `active` / no record → proceeds.
- **Dev bypass** short-circuits (no status read).
- **Fail-open, except recently seen deletions** (accepted risk, OD-06): when the status read fails (for example a DynamoDB outage), the request is **allowed** and `account_status_gate_error` is logged — a status-store outage must not lock out all users. The one exception: an account that *this server process* read as `deleted` within the last 5 minutes (`KNOWN_DELETED_TTL_MS = 5 * 60 * 1000`, `account-guard.ts:49`; a per-process, in-memory cache) fails **closed** with `403 account_deleted` and logs `account_status_gate_fail_closed`. A later successful read of a non-deleted status clears that entry. **Residual risk:** during a status-store outage, a deleted account can still reach mutating routes on any process that has not read it as deleted in the last 5 minutes (a cold Lambda, another instance, or a deletion older than the window). The owner accepted this risk for v1 (OD-06); the behaviour is not changed, only documented. Pinned by `app/app/api/book/_lib/account-guard.test.ts`: `:104` (a read error fails open for a user never seen as deleted), `:113` (a read error fails closed for a recently deleted user) and `:128` (a non-deleted read clears the cache, so a later error fails open again).

The decision is factored into a pure `decideAccountAccess(status)` for unit testing.

**Every user-facing Book API route uses `requireActiveBookUser`** (≈60 routes were migrated). `requireAdminUser` composes on it, so a deleted/deactivated admin can't operate admin endpoints either.

**Exempt routes** (intentionally stay on bare `requireUser` so a deactivated/deleted user can still use them):

| Route | Why |
| --- | --- |
| `POST me/account/delete` | self-service delete must work |
| `POST me/account/deactivate` | self-service deactivate must work |
| `GET me/export` | data portability while deactivated; after a deletion there is nothing left to export |
| `GET me/entitlements` | subscription info |

Non-book `auth/session` and `me` already degrade gracefully and are left as-is. The 5 public/no-auth routes (catalog, book detail, concept-graph, search-index, Stripe webhook) are untouched.

> **When adding a new user route:** use `requireActiveBookUser`, not `requireUser`, unless it must be reachable while deactivated/deleted.

## Self-service flows

- **Deactivate** (`me/account/deactivate`): status → `deactivated`; Stripe sub set to `cancel_at_period_end`. Reversible — signing back in reactivates.
- **Delete** (`me/account/delete`, requires body `{confirm:"DELETE"}` and a sign-in within the last 10 minutes): closes the account and erases its data in the same request. See [Self-service deletion](#self-service-deletion). UI: `app/book/settings/components/DangerZone.tsx` and the iOS app.
- **Export** (`me/export?format=json|csv|markdown`): full personal data export, wired in `ExportModal.tsx`. (Note: does not yet include the analytics table — tracked separately.)

### Self-service deletion

`me/account/delete/route.ts` works in this order:

1. Status → `deleted`. From here every other route answers `403 account_deleted`. If this write fails the request fails, and nothing else has happened.
2. An ops row of kind `account_erase` is written, before any delete, so that a function stopped half-way still leaves something an admin can find.
3. Cognito sessions are revoked, the Apple token is revoked, the Stripe subscription is cancelled. These read rows that step 4 removes.
4. `eraseUserData` runs (the steps are listed under [Complete erasure](#complete-erasure)).
5. The ops row is removed when the erasure is complete. Otherwise it gets the reason and the `OpsFailure` metric fires.

The reply is `{ success, redirectTo }` in every case after step 1: the account is closed, whatever happens to the erasure.

| Situation | What happens |
| --- | --- |
| The erasure fails or is partial | The reply is a success; one unresolved `account_erase` row and the ops alarm remain. |
| The function is stopped half-way | The row from step 2 remains (no alarm: nothing was left running to raise it). Every delete can be repeated, and rows that lead to data outside the user's partition go last, so a repeat finds all of it. |
| The client times out and repeats | The repeat is accepted while the sign-in is less than 10 minutes old, also after the Cognito user is gone, and continues where the first request stopped. Later than that it answers `401 reauth_required`, and the ops row from step 2 is the way to finish. |
| Two deletes run at the same time | Both finish; each delete is a no-op when the other was first. |
| A heavy account | The erasure starts no new delete 30 seconds after the request began, and the reply is sent after 40 at the latest (the function stops at 45, the iOS client at 60). A repeat or the admin erase continues. |
| A Stripe event arrives during or after | It is acknowledged and writes nothing (`stripe-deleted-account.ts`). Refunds and disputes are still recorded as billing events. This holds only for an account whose data is erased: one that an admin closed with the lifecycle action still follows its subscription. |
| An App Store notification arrives during or after | Its transaction requires that the account status is not `deleted`, and the map that leads to the user is gone. |
| The reminder job runs during or after | It asks for the account status before its first write for each reader and skips a deleted one. |
| A scenario is submitted or approved during or after | Everything the submission or decision writes is one transaction that requires that the account status is not `deleted` (a rejection requires only that the submission still exists), so nothing is published or queued after the erasure looked for it. |
| A late write lands in the erased partition | The erasure ends with one more pass over the partition, and a status row stays for 24 hours so late requests are still refused. |

## Admin tooling

- **View** current status + history in the user-detail drawer (`UsersClient.tsx`); `GET admin/users/[userId]` now returns `accountStatus`, `accountStatusChangedAt`, `accountStatusHistory`.
- **Lifecycle actions** — `POST admin/users/[userId]/account-status` `{ action: "reactivate" | "deactivate" | "delete", reason? }`. They change the status and record `changedBy: admin:<id>`. `deactivate` also sets an active Stripe subscription to end at the period end, and `delete` cancels it at once; a failed cancellation is recorded as an operational failure. Unlike the reader's own delete, this `delete` erases no data; run the erasure below to remove it.
- **Repeat an erasure** — `POST admin/users/[userId]/erase` `{ confirm: "ERASE" }`. **Irreversible.** The Ops dashboard offers it on every `account_erase` row; a complete run removes the row.

## Complete erasure

`eraseUserData` (`account-erasure.ts`) serves both self-service deletion and the admin tool:

1. Rows outside the user's partition, found through rows inside it: quiz attempts, pair invites, risk events, referral code, Apple transaction map, published scenarios with their lookup and moderation-queue rows, the partner's half of an active reading pair.
2. Stripe customer object, its reverse map and the marks of trial-ending emails sent to it.
3. The user's partition `BOOKUSER#<userId>`, but only when everything in 1 and 2 is gone. Otherwise the rows that lead to the remainder stay for a repeat; everything else is still deleted.
4. The analytics partition `USER#<userId>` (snapshot and events).
5. Spoken-name greeting clips in the content bucket (`book-content/audio-segments/names/<userId>-<timeOfDay>.…mp3`; `erasure-greeting-audio.ts`). The bucket is versioned, so every stored version and delete marker is deleted by version id. Both server roles hold the delete and list-versions rights this needs, limited to that prefix.
6. The Cognito user (resolve `Username` by `sub` filter → `AdminDeleteUser`).

A failed step never stops the others. It marks the result `partial` and adds a line to `residualWarnings` that names the error only, never the user id or a clip name. A permanent record is written to `BOOKERASURE#LOG`, outside the user's partition and without a plaintext identifier.

**What stays, on purpose:** billing events (tax), moderation reports for and against the user (365 days), the erasure log, gift and license code rows, audit rows of admin plan changes with the reason the admin typed, requests from the public book-request form, the email suppression list, other users' own rows that hold the opaque user id (blocks, notifications, pair history), and operational failures (18 months). Some rows with a short life expire by themselves: the account status row (24 hours), the marker that an admin's bulk notice was sent (2 days), the daily reader marker (8 days) and cached Ask answers, which hold the question but no user id (30 days). Database backups age out after 35 days. Periods: [DATA-RETENTION.md](./DATA-RETENTION.md).

**Known residual:** risk events and referral codes written before their reverse pointers existed cannot be found and are not deleted.

## Operational alerting (Stripe / erasure failures)

Stripe cancellation failures during delete/deactivate are **no longer swallowed**. `captureStripeCancelFailure` (`ops-failure-repo.ts`) does three things:

1. `console.error("stripe_cancellation_failed", …)`
2. records a `BOOK_OPS_FAILURE` item (partition `BOOKOPSFAILURE`) for in-app follow-up
3. `recordOpsFailure` emits a single unified CloudWatch metric `ChapterFlow/Ops · OpsFailure` (dimensioned by `kind`) — emitted for every failure kind (stripe cancellation, stripe customer delete, cognito delete) and for an incomplete erasure, so one alarm covers them all. Emitted even if the DynamoDB persist fails.

Surfaced in the **admin Ops dashboard** (`OpsClient.tsx`): an "Operational failures" panel lists unresolved items with **Retry** (re-attempts the Stripe call for cancellation kinds, `resource_missing` counts as success; repeats the whole erasure for `account_erase`) and **Resolve** (mark handled). Backed by `GET/POST admin/ops-failures`.

A backend **CloudWatch alarm** (`OpsFailure ≥ 1` in 5 min) and the existing table-throttle alarms publish to the **`ChapterFlowOpsAlerts` SNS topic**.

## Required infra / deploy steps

The app code works without these, but the alerting + erasure aren't fully live until deployed:

1. **`CHAPTERFLOW_OPS_ALERT_EMAIL`** at CDK synth time → subscribes that inbox to `ChapterFlowOpsAlerts` (confirm the SNS subscription email).
2. **IAM** (auto-added in CDK, needs deploy):
   - server Lambda: `cloudwatch:PutMetricData` (namespace-scoped to `ChapterFlow/Ops`).
   - server Lambda: `cognito-idp:ListUsers` + `cognito-idp:AdminDeleteUser` (scoped to `COGNITO_USER_POOL_ID` when set at synth).
   - server and admin Lambdas: `s3:DeleteObject`, `s3:DeleteObjectVersion` and `s3:ListBucketVersions` on the content bucket, limited to the greeting-clip prefix. Without it, a deletion leaves the clips and reports an incomplete erasure.
3. **`COGNITO_USER_POOL_ID`** must be set in the server runtime env for Cognito erasure.
4. New dependency: **`@aws-sdk/client-cognito-identity-provider`**.
5. Deploy both stacks: `npm --prefix infra run build` then `cdk deploy` (backend + frontend).

## Reversal & recovery

- **Deactivated** users self-reactivate by signing in.
- **Deleted** users cannot be recovered: their data is erased. The admin `reactivate` action only changes the status row; it is useful for accounts an admin closed with the lifecycle action, which erases nothing. While such an account is closed its plan still changes with its Stripe subscription, so a reactivated account has the plan it pays for.
- A closed account whose data has not been erased, for example one closed with the lifecycle action, keeps its data until the admin erase is run for it.
