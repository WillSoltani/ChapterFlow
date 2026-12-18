# User safety: blocks and moderation reports

The backend half of the shipped iOS safety feature (WP-BE-MODERATION-01). Before
this existed, every block and report the app filed 404'd against the deployed
API, retried to its ceiling and quarantined: the client was honest about it
("Block couldn't be sent"), but no report reached a human and a blocked user kept
receiving nudge pushes.

## Routes

| Method | Path | Auth | Body / query | Success |
|---|---|---|---|---|
| POST | `/app/api/book/me/blocks` | active user | `{ "userId": "<string>" }` | 200 `{ "success": true }` |
| DELETE | `/app/api/book/me/blocks/{userId}` | active user | — | 200 `{ "success": true }` |
| GET | `/app/api/book/me/blocks` | active user | — | 200 `{ "blockedUsers": [ { "userId", "blockedAt" } ] }` |
| POST | `/app/api/book/moderation/reports` | active user | `{ targetUserId?, contentId?, contentType?, reason, details? }` | 201 `{ "reportId", "status": "received" }` |
| GET | `/app/api/book/admin/moderation/reports` | **admin** | `?status=&limit=&cursor=` | 200 `{ status, reports, nextCursor }` |
| PATCH | `/app/api/book/admin/moderation/reports/{reportId}` | **admin** | `{ "status": "reviewed"\|"dismissed"\|"actioned", "note"? }` | 200 `{ report }` |

The two user-facing POSTs accept an `Idempotency-Key` header — the client's
outbox row id — and dedupe through the shared primitive
(`idempotency-core.ts` / `idempotency-repo.ts`), so a retry after an ambiguous
failure never places a second block or files a second report. When a request
fails, `runIdempotent` releases the reservation instead of storing an outcome
(`_lib/idempotency-core.ts:103-107`), so a same-key retry re-runs the failed
step rather than replaying a stale response. If releasing the reservation
itself fails — the conditional delete in `_lib/idempotency-repo.ts:129` only
swallows a concurrent-completion race, not a genuine store failure — the
record is left `in_progress`, and same-key retries get `409
idempotency_in_progress` until that record's 24h TTL expires.

The admin guard is `requireAdminUser` (the same guard the other 40+ admin routes
use). `/book/admin/reports` (below) is the UI over the two admin routes.

### Report vocabulary

`reason` is a bounded string. The values the shipped client sends are
`harassment`, `spam`, `inappropriate_content`, `impersonation`, `other` — the
wire encoding of `ReportReason` in the iOS `SafetyModels.swift`. That enum
carries an `.unknown(String)` case by design, so the server accepts **any**
bounded reason rather than rejecting one it doesn't recognise; rejecting would
make the tolerance one-way and lose a real report.

`contentType` is a client surface tag. The tags the client ships, exhaustively:
`public_profile`, `reading_pair`, and `gift` (where `contentId` is the gift
code). Any other bounded tag is accepted and stored verbatim — a report from a
surface added later must still reach a moderator. A newly shipped tag belongs in
`KNOWN_REPORT_CONTENT_TYPES` in `safety-core.ts` and in this list.

### Rejections and limits

| Condition | Response |
|---|---|
| Report names neither `targetUserId` nor `contentId` | 400 `invalid_input` |
| Report targets the reporter | 400 `invalid_input` |
| `details` longer than 2000 chars | 400 `invalid_input` (**rejected, not truncated**) |
| `reason` missing, or longer than 64 chars | 400 `invalid_input` |
| More than **20 reports per user per UTC day** | 429 `rate_limited` |
| Blocking yourself, or a `userId` longer than 200 chars | 400 `invalid_input` |
| More than **500 blocks** on one account | 409 `block_limit_reached` |
| Admin PATCH `reportId` over 128 chars or outside `[A-Za-z0-9-]` | 400 `invalid_report_id` |
| Admin list `?cursor=` over 2000 chars or outside base64url charset | 400 `invalid_cursor` |

`details` is rejected rather than clipped on purpose: a moderator reading a
quietly truncated report would be reading evidence the reporter never agreed to
send.

The `reportId` and `cursor` bounds exist because both are used to build (or
decode) a DynamoDB key before any repo call runs — `reportId` is concatenated
straight into `moderationReportLookupPk`, and `cursor` is base64url-decoded and
`JSON.parse`'d as a `LastEvaluatedKey`. `safety-core.ts`'s
`parseModerationReportId` / `parseModerationCursor` reject an over-long or
off-charset value before either of those happens.

## Runbook: who is alerted, and how to work the queue (WP-BE-MODERATION-01, OD-20)

**Who is alerted, and how the inbox is configured.** Every newly filed report
sends exactly one email, after the report is durable, to
`MODERATION_ALERT_EMAIL` when that SSM parameter is set and non-empty,
otherwise to the resolved support address (`EMAIL_SUPPORT_ADDRESS`, default
`support@chapterflow.ca`; see [ENVIRONMENT.md](ENVIRONMENT.md)). The email
carries the report id, the reason and surface labels, the filing time and the
respond-by time (both UTC), and a link to `/book/admin/reports` when
`CHAPTERFLOW_APP_BASE_URL` is configured — nothing else. It never carries
`details`, a user id or an email address (the copy outlives the report's
365-day TTL and the reporter's erasure, so it must hold nothing personal — see
[DATA-RETENTION.md](DATA-RETENTION.md)). A replayed idempotent retry, a 400, a
429, an auth failure and a 409 `idempotency_in_progress` each send no alert —
only a genuinely NEW report does. The alert is sent even when the idempotency
outcome cannot be stored: if `store.complete` fails twice, `runIdempotent`
logs `idempotency_complete_failed`, still answers the applied 201, and the
route still sends the alert for the report it just filed (pinned by the
"a store.complete throw after a durable report still sends or logs the alert"
test in `moderation/reports/route.test.ts`); a same-key retry then answers 409
`idempotency_in_progress` until the reservation goes stale, so it neither files
nor alerts twice inside that window. Sending is best-effort and isolated from
the report: a skipped or failed send never changes the 201 response, and is never
silent — it logs `moderation_report_alert_skipped` (no sender configured) or
`moderation_report_alert_failed` (the send itself failed or threw), each
carrying the `reportId` and a reason code, never an email address or a user id
(`_lib/moderation-alert.ts` / `_lib/moderation-alert-core.ts`).

**Target response time: 24 hours from the filing time**, stated in the alert
email and enforced visually, not automatically: `/book/admin/reports` flags a
`received` report as overdue once it has been open more than 24 hours. Closed
reports are never flagged overdue. A `received` report whose filing time cannot
be parsed is neither overdue nor not overdue: its age is unknown
(`isReportOverdue` returns `null`). The row shows "unknown age" and carries no
Overdue badge. The queue's summary line counts such rows separately
(`countOverdue` returns the overdue and unknown-age tallies) and says
"overdue status unknown for N reports with an unreadable filing time"; it
never reads "none overdue" while a loaded row has an unknown age.

**The admin queue page**, `/book/admin/reports` (inside the existing admin
shell, gated the same as every other admin route —
`app/book/admin/layout.tsx`'s admin-group check): lists reports one status at a
time (`received` by default, then `reviewed`, `dismissed`, `actioned`), shows
the overdue flag, and closes a report with a chosen status and an optional
note. It reads and writes only the two admin routes documented above and never
removes a row until the close PATCH has actually answered 200. A `409
report_conflict` means another admin already moved the report out of the
status being viewed, so the reload that follows can legitimately no longer
contain that row — the page never removes it itself; the row simply stops
coming back from the server. What the page guarantees is disclosure, not row
survival: a page-level notice names the conflict, is never scoped to (or
hidden by) the row it was about, and stays visible through the reload and the
loading state that follows it, so this never reads as a silent successful
close. While more pages remain unloaded it never states a total report
count or claims nothing is overdue among rows it hasn't fetched yet — unknown
is not empty.

**What `reviewed`, `dismissed` and `actioned` mean.** These are the only
statuses an admin may set (`received` is the filed state, not a destination —
re-opening a closed report would erase the record of who closed it and when;
a fresh concern gets a fresh report):
- **`reviewed`** — a moderator looked at it and it did not need a further
  action against the reported account.
- **`dismissed`** — a moderator looked at it and judged the report itself
  unfounded (mistaken, in bad faith, or a duplicate).
- **`actioned`** — a moderator looked at it and DID take an action against the
  reported account. "Actioned" does not itself suspend anyone: this page has
  no suspension control by design (OD-20 asks for list-and-close only).

**How to act on an account.** Closing a report as `actioned` records the
decision; it does not perform it. Take the actual account action (suspend,
warn, etc.) from the admin **Users** page
(`app/app/api/book/admin/users/[userId]/account-status`), then close the
report here to record that it was handled.

**What to do when alerts fail.** The page is the backstop. Because a report's
201 response and its alert are deliberately isolated (a broken mailbox or a
misconfigured `SES_SENDER_EMAIL` must never fail the report itself — see the
"Moderation alert" comment on `POST /book/moderation/reports`), a run of missed alerts is
invisible from the outside. Check `/book/admin/reports`'s `received` tab
periodically regardless of whether alerts are believed to be working, and
watch CloudWatch for `moderation_report_alert_skipped` /
`moderation_report_alert_failed` events. Real SES delivery to a staffed inbox
is not provable from this repo alone (no local test can prove an external
inbox received mail) — file one report after each deploy and confirm the
email arrives.

## Enforcement points

A block is enforced **bidirectionally** — the action is refused whether the actor
blocked the recipient or the recipient blocked the actor. One-directional
enforcement would leave the person who did the blocking able to keep acting on
their target, which is the same harm from the other side.

Every refusal uses the same envelope, `403 { "error": { "code": "blocked", … } }`,
which the iOS client renders generically. The message is deliberately symmetric
and never says which party placed the block.

| Enforcement point | File |
|---|---|
| Nudge a partner | `me/pairs/[partnerId]/nudge/route.ts` |
| Accept a pair invite | `me/pairs/accept/[code]/route.ts` → `pair-repo.ts` `assertNotBlocked` |
| Claim a gift | `me/gifts/[code]/claim/route.ts` |
| Notification fan-out (in-app, email, push) | `notifications-repo.ts` `createNotification` |

**Pair invite creation is not an enforcement point, and cannot be.** An invite is
an untargeted code — `createPairInvite` names no recipient — so the only moment
both parties are known is at accept. That is where the check lives.

**Push is why this has to be server-side.** The APNs payload carries `type`,
`bookId`, `chapterNumber`, `targetId` and `deepLink` and nothing identifying the
sender, so the device cannot filter a nudge on arrival — and by the time it
could, the phone has already buzzed, which is the harm.

### The notification filter

`createNotification` takes an optional `actorUserId`: the human who caused the
notification. When present and different from the recipient, fan-out is refused
if either party blocked the other, at a gate that sits **above all three
channels** so no channel can be added that bypasses it.

The claim "every actor-originated notification is filtered" is checked, not
asserted: `notification-actor-callsites.test.ts` discovers every
`createNotification(` call site in the **entire repository, with no path
restriction** — earlier the scan covered only `app/`, `infra/`, `lib/`, which
silently left `components/`, `hooks/`, `scripts/` and `tests/` unscanned even
though this doc claimed "the whole repo", a claim the code did not back
(r2-m2) — from source and compares it against a pinned classification. Adding
a call site anywhere fails that test until it is classified; narrowing the
scan's own pathspec back to any subset of the tree fails the `M5/S` test even
on a tree where narrowing would not currently change what's discovered. Today
exactly one site is human-actor-originated (the partner nudge); the rest are
system-originated (the recipient's own badge, streak, quiz, event or scenario
outcome) or admin-originated (segment sends, moderation decisions), and those
must **not** pass an actor — fabricating one would be worse than omitting it,
and a peer block must never suppress an administrative message.

A second, separate scan in the same file covers a structurally different gap:
`infra/lambda`'s cron jobs (reading-reminder, streak-at-risk, weekly-digest,
welcome-back-nudge, commitment-followup) are standalone-bundled and cannot
import `server-only` app code, so they never call `createNotification` at all —
they write their `BOOK_USER_NOTIFICATION` row directly and are therefore
invisible to the scan above. Every such file is discovered and pinned
separately; today all five are self-notifications (the row's `userId` is the
same account the cron pass is iterating) with no other human actor to filter,
and a future direct-write site that targets a *different* user fails that
pinned-set test until it is reviewed. The claim that the gate is actually
*effective*, not just positioned before the channel markers, is proven by an
executed test in the M6 section of `notification-actor-callsites.test.ts`: it
drives the real `createNotification` against a stubbed DynamoDB client and
asserts that a blocked actor's call sends no in-app row, no email, and no push
— in both directions (blocked → nothing; not blocked → the row IS written).

### Blocking ends an active pair

`POST /book/me/blocks` ends an active pair with the blocked user, server-side,
via `pair-repo.deletePair`. Without this, the **partner's** client would keep
showing an active pair. Ending the pair server-side, rather than relying on
either client's local state, is what makes both clients agree. The
block is written first, so the row itself is never undone if ending the pair
then fails — the enforcement points above still refuse every directed action
either way. But the REQUEST is not allowed to report success on a failed pair
end: doing so would let a same-key retry replay a stored "200" instead of
re-attempting the pair end, leaving the partner's client showing an active pair
forever. A failed pair end therefore fails the request with `502
block_pair_end_failed` and stores no idempotency outcome, so a retry with the
same `Idempotency-Key` re-attempts exactly the pair-end step.

### Blocking clears the blocked user's rows from the inbox

`POST /book/me/blocks` also removes every in-app notification row the blocked
user caused (`notifications-repo.deleteActorNotifications`), so a pre-block
nudge from someone you just blocked does not sit in your inbox or count toward
your unread badge. This runs AFTER the block row and any pair end are durable
and BEFORE the 200, under the same rule as the pair end above: a failed
cleanup fails the request with `502 block_inbox_cleanup_failed` and stores no
idempotency outcome, so a same-key retry re-attempts exactly the cleanup step.
Only a fully applied block — row placed, pair ended, AND the inbox cleaned —
answers 200.

This is a query-and-delete over the blocker's own `NOTIF#` partition at block
time, not a filter applied on every notification-bell poll: notifications have
no TTL and that partition only grows for the life of the account, so a filter
applied to `GET /book/me/notifications` (polled every 60 seconds) would put an
unbounded cost on the common path for a rare action. Rows written before this
change carry no `actorUserId` and are therefore invisible to this cleanup — a
disclosed limit, not silently guessed at (see
[DATA-RETENTION.md](DATA-RETENTION.md)).

## Storage and retention

| Record | Key | Retention |
|---|---|---|
| Block | `BOOKUSER#<blocker>` / `BLOCK#<blockedUserId>` | durable, no TTL |
| Report (canonical) | `BOOKMODERATION#QUEUE#<STATUS>` / `<createdAt>#<reportId>` | 365-day TTL |
| Report locator | `BOOKMODERATION#LOOKUP#<reportId>` / `META` | 365-day TTL |
| Daily report counter | `BOOKUSER#<reporter>` / `REPORT_LIMIT#<date>` | 3-day TTL |

Blocks live in the **blocker's** partition. That buys two things at once: account
erasure's partition sweep reaches them with no reverse-pointer, and "did B block
A?" is a point read of B's partition at `BLOCK#A`, so bidirectional enforcement
needs no GSI.

Reports live **outside** every user partition and carry no reverse-pointer, so a
reporter cannot delete the evidence against someone by erasing their own account.
The full policy, its cost, and how to reverse it are in
[DATA-RETENTION.md](DATA-RETENTION.md).

Status changes move the queue row between partitions and rewrite the locator in
one `TransactWrite`, so two admins racing produce one winner and one
409 `report_conflict` — never a report in two queues. Closing is one-way:
`received` is not a settable status, because re-opening would erase the record of
who closed it.

## Known limits, disclosed

- **A block against a non-existent user id is accepted.** The server does not
  verify that the target exists, because the client cannot either, and a safety
  action must not fail for a reason the user can't act on. It is bounded instead:
  200 characters, 500 rows per account.
- **A block row referencing a later-erased account remains.** It lives in the
  blocker's partition and holds only an opaque Cognito sub. Removing it would
  silently un-block someone.
- **The block-list cap is a read-then-write check.** Concurrent blocks can
  overshoot 500 by a handful. A transactional counter would add a hot item to
  every block for no safety gain.
- **`/book/users/{userId}/profile` — the public-profile route the iOS client
  calls — still does not exist.** It is a separate contract drift, out of scope
  here, and the `public_profile` report surface therefore has no backend page to
  report *from* yet. Reporting a `public_profile` still works; reaching one does
  not.
