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
failure never places a second block or files a second report.

The admin guard is `requireAdminUser` (the same guard the other 40+ admin routes
use). There is no UI; these two routes are the moderator surface.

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
`createNotification(` call site in the **whole repo** (`app/`, `infra/`, `lib/`
— not just `app/`) from source and compares it against a pinned classification.
Adding a call site anywhere fails that test until it is classified. Today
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
via `pair-repo.deletePair`. The acting client already hides the pair locally, but
without this the **partner's** client would keep showing an active pair. The
block is written first, so the row itself is never undone if ending the pair
then fails — the enforcement points above still refuse every directed action
either way. But the REQUEST is not allowed to report success on a failed pair
end: doing so would let a same-key retry replay a stored "200" instead of
re-attempting the pair end, leaving the partner's client showing an active pair
forever. A failed pair end therefore fails the request with `502
block_pair_end_failed` and stores no idempotency outcome, so a retry with the
same `Idempotency-Key` re-attempts exactly the pair-end step; only a fully
applied block (row placed AND pair ended) answers 200.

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
