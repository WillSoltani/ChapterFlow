# Data Retention Matrix

How long ChapterFlow keeps each class of stored record, and how that retention
is enforced. Authored for #16 (launch-readiness hardening). For the privacy-policy
wording shown to users see [`app/legal/privacy/page.tsx`](../app/legal/privacy/page.tsx);
for account-deletion vs erasure mechanics see
[`ACCOUNT_LIFECYCLE.md`](./ACCOUNT_LIFECYCLE.md).

> **Periods below are operational defaults, owner-ratifiable.** "Retained —
> legal/fraud" classes have NO automatic expiry on purpose; their concrete legal
> retention period is an owner/counsel decision and is enforced by *not* stamping
> a TTL, not by this doc.

## Enforcement mechanisms

- **DynamoDB TTL** — a numeric `ttl` attribute holding the expiry as **epoch
  SECONDS** (DynamoDB requirement; never milliseconds). DynamoDB reaps expired
  items **asynchronously, typically within ~48h** (occasionally longer). TTL is a
  best-effort lifetime floor, **not** a precise or secure delete. Two tables have
  the attribute enabled: the main app table (`ChapterFlowApp`) and the analytics
  table (`ChapterFlowAnalytics`). The helper is `ttlEpochSeconds(retentionDays)`
  in [`keys.ts`](../app/app/api/book/_lib/keys.ts); the single ttl-vs-durable
  source of truth is `retentionPolicyFor(entity)` in the same file (pinned by
  [`keys.retention.test.ts`](../app/app/api/book/_lib/keys.retention.test.ts)).
- **Erasure on deletion** — run by [`account-erasure.ts`](../app/app/api/book/_lib/account-erasure.ts)
  when a user deletes their account, or by an admin on request (GDPR/CCPA).
- **Indefinite** — retained until an explicit operator/legal action; no automatic
  deletion.

> **No backfill.** Enabling TTL on the analytics table is online and
> non-destructive: existing rows that predate the change carry no `ttl` and are
> **never** reaped. We deliberately do **not** backfill `ttl` onto historical
> rows — doing so would mass-delete history the moment TTL turned on. Only rows
> written after the deploy age out.

## Matrix

| Record class (`entity`) | Store | Retention | Mechanism | Notes |
|---|---|---|---|---|
| Analytics **EVENT** rows (`BOOK_ANALYTICS_EVENT`) | analytics table | ~18 months | **DynamoDB TTL** | Append-only event stream (`putEvent` in `analytics-repo.ts`); unbounded growth. |
| Analytics **SNAPSHOT** (`BOOK_ANALYTICS_SNAPSHOT`) | analytics table | Indefinite (until erasure) | Erasure on deletion | Durable per-user rollup. Written via `UpdateCommand` and **never** carries `ttl`. NOT the same as the event stream. |
| Operational failures (`BOOK_OPS_FAILURE`) | app table | ~18 months | **DynamoDB TTL** | High-volume ops log; no compliance value once acted on. Holds the raw user id. The `account_erase` row is deleted when the erasure completes. |
| Share events (`BOOK_USER_SHARE_EVENT`) | app table | ~18 months | **DynamoDB TTL** | Engagement telemetry. |
| Rate-limit / dedup counters (export limit, nudge dedup, Ask cache, pairing invites) | app table | Hours–days | **DynamoDB TTL** | Ephemeral; ttl set at write time by their own writers (pre-existing). |
| Stripe webhook idempotency marker (`BOOK_STRIPE_WEBHOOK_EVENT`) | app table | PROCESSING lease ttl'd; **DONE retained forever** | DynamoDB TTL (lease only) | Owned by #10's claim-lease (`claimStripeWebhookEvent`/`completeStripeWebhookEvent`). The DONE flip **REMOVEs** the ttl. Retention (#16) must never stamp/alter this marker. |
| Billing events — refunds, disputes (`BOOK_BILLING_EVENT`) | app table | **Retained — legal/tax** | Indefinite | Finance audit. Period is an owner/counsel decision. |
| Risk / fraud events (`BOOK_RISK_EVENT`) | app table | **Retained — fraud** | Indefinite | Abuse/fraud investigation. Period is an owner/counsel decision. Reachable by erasure via #4 reverse-pointers. |
| Account-status changes (`BOOK_ACCOUNT_STATUS_CHANGE`) | app table | **Retained — compliance** | Indefinite (within user partition) | Immutable account-lifecycle audit; swept by erasure with the rest of the user partition. |
| Erasure audit log (`BOOK_ERASURE_LOG`) | app table | **Retained — compliance** | Indefinite | Permanent proof an erasure occurred (HMAC of the sub, no plaintext identifier — #4b). Lives **outside** the user partition so it survives erasure. |
| Moderation reports (`BOOK_MODERATION_REPORT`) | app table | **365 days** | **DynamoDB TTL** | User-filed safety reports. Keyed **outside** the reporter's partition (`BOOKMODERATION#QUEUE#<STATUS>`), so a reporter erasing their account does **not** delete them — see the policy note below. Written by `moderation-repo.ts`. |
| Moderation report locator (`BOOK_MODERATION_REPORT_LOOKUP`) | app table | **365 days** | **DynamoDB TTL** | reportId → (status, createdAt) pointer used by the admin PATCH. Same period as the report it points at, pinned by `keys.retention.test.ts`. |
| Daily report counter (`BOOK_MODERATION_REPORT_COUNT`) | app table | 3 days | **DynamoDB TTL** (writer-set) | Rate-limit counter; ttl set by `enforceDailyUserLimit`, same class as `BOOK_EXPORT_COUNT`. |
| User blocks (`BOOK_USER_BLOCK`) | app table | Account lifetime | Erasure on deletion | A block is durable and carries **no** ttl — a safety block that silently lapsed would be worse than one never placed. Stored in the **blocker's** partition (`BLOCK#<blockedUserId>`), so the erasure partition sweep removes the blocks that account placed. |
| Spoken-name greeting clips (`book-content/audio-segments/names/`) | content bucket (S3) | Account lifetime | Erasure on deletion | Generated on first listen; hold the reader's spoken display name and are keyed by the user id. Erasure deletes every stored version ([`erasure-greeting-audio.ts`](../app/app/api/book/_lib/erasure-greeting-audio.ts)). |
| Core user data — entitlement, progress, profile, settings, book/chapter state, quiz state, notes, FSRS cards | app table | Account lifetime | Erasure on deletion | Retained while the account is active or deactivated. Deleting the account erases it in the same request ([`account-erasure.ts`](../app/app/api/book/_lib/account-erasure.ts)); an erasure that could not finish leaves an `account_erase` operational failure for an admin to repeat. |
| Published scenarios (`BOOK_SCENARIO_APPROVED`), their lookup and moderation-queue rows | app table | Account lifetime | Erasure on deletion | Stored under the chapter, not the user. Found through the submission rows in the user's partition, which stay until these are gone. |
| Daily reader marker (`BOOK_DAILY_READER_MARKER`) | app table | 8 days | **DynamoDB TTL** | Counts a reader once per book and day. Stored under the book; its key holds the user id. |
| Bulk-notice marker (`ADMIN_NOTIFY_DEDUP`) | app table | 2 days | **DynamoDB TTL** | Sends an admin's bulk notice to a reader only once; holds the user id. |
| Cached Ask answers (`AI_CACHED_ANSWER`) | app table | 30 days | **DynamoDB TTL** | Stored under the book; hold the question text and the answer, no user id. |
| Trial-ending email marks (`BOOK_TRIAL_ENDING_EMAIL`) | app table | Account lifetime | Erasure on deletion | One per Stripe customer and trial, so the notice is sent once. Deleted together with the Stripe customer. |
| Tombstone of a deleted account (`BOOK_ACCOUNT_STATUS`, status `deleted`) | app table | 24 hours after a complete erasure | **DynamoDB TTL** | Refuses late requests with a token that is still valid. |
| Gift and license codes | app table | **Retained** | Indefinite | Hold the opaque user id of the giver or redeemer, so a code works once. |
| Admin audit rows (`ADMIN_AUDIT`) | app table | **Retained** | Indefinite | Filed under the acting admin. A plan change made by hand holds the target user's opaque id, the plan before and after, and the reason the admin typed. |
| Public book requests (`BOOK_REQUEST`) | app table | **Retained** | Indefinite | Sent without an account; hold the email address the sender typed. |
| Email suppression (`BOOK_EMAIL_SUPPRESSION`) | app table | **Retained** | Indefinite | Addresses that bounced or complained; keyed by address, not by account. |
| Database backups (point-in-time recovery) | DynamoDB | 35 days | AWS default window | Production only. |

## TTL defaults summary

| Class | Default period | Owner-ratifiable? |
|---|---|---|
| Analytics events | 18 months | yes |
| Ops failures | 18 months | yes |
| Share events | 18 months | yes |
| Billing/tax (refunds, disputes) | retained (legal/tax) — period TBD by counsel | **requires legal confirmation** |
| Risk/fraud events | retained (fraud) — period TBD by owner | **requires owner confirmation** |
| Moderation reports | **365 days** | yes — see the policy note below |
| User blocks | no expiry (account lifetime) | yes |

In-app notification rows (`BOOK_USER_NOTIFICATION`) now hold the human actor's
opaque Cognito sub (`actorUserId`) when one caused the notification, so a block
can find and remove that actor's rows from the recipient's inbox
(CR1-ungated-branch-review-12); rows written before this change carry no
`actorUserId` and are therefore invisible to that cleanup — a disclosed limit,
never guessed at.

## Policy note — moderation reports and account erasure (WP-BE-MODERATION-01)

This is a **default, chosen under owner delegation, and it is reversible.** It is
recorded here because it is a real privacy trade-off, not an implementation
detail.

**The default:** a moderation report is retained for **365 days** on a DynamoDB
TTL and is **NOT deleted when the REPORTER erases their account.**

**Why:** a report is evidence held for the safety of the person reported *on* and
for the operator who has to act on it. If reports lived in the reporter's
partition, the erasure sweep would delete them, and erasing an account would
become a way to withdraw the evidence against someone — including one's own
retaliation reports. The lawful basis relied on is abuse prevention / the
legitimate interest in operating a safe service, not consent, which is why an
erasure request does not reach it.

**What it costs:** a report retains the reporter's user id for up to a year after
they have asked to be forgotten. Nothing else about them is kept, and the report
is unreachable from any user-facing route (`/book/admin/moderation/reports` is
admin-only).

**How to reverse it:** the period lives in one constant,
`RETENTION_DAYS_MODERATION_REPORT` in `app/app/api/book/_lib/keys.ts`, and is
pinned by `keys.retention.test.ts`. To make reports erasable with the reporter
instead, write an erasure reverse-pointer at report-creation time (the `#4a`
pattern in `erasure-pointers-core.ts`) — `account-erasure.ts` documents, at the
residual-warnings block, exactly why one is deliberately absent today.

**Blocks are the opposite case, and deliberately so.** A block placed *by* an
account is erased with that account's partition. A block placed *against* it is
not: that row lives in someone else's partition, holds only an opaque Cognito
sub, and is what keeps *their* block working. Both behaviours are pinned in
`erasure-pointers-core.test.ts`.

## Deploy note

Enabling the analytics-table TTL attribute is the one owner-operated gate for
this change (online, non-destructive, no backfill). The real risk is **code**
mis-stamping a durable class with a `ttl` — that is guarded by the no-ttl
comments at each durable write site and by `retentionPolicyFor` +
`keys.retention.test.ts`.
