# Universal links: the canonical path table

This is the one table of web paths that matter to iOS universal links. It covers which paths the Apple
App Site Association (AASA) file claims, and the paths it deliberately leaves to the browser.

- **Served by:** `GET /.well-known/apple-app-site-association`
  (`app/.well-known/apple-app-site-association/route.ts`).
- **Claimed patterns:** the exported constant `IOS_UNIVERSAL_LINK_PATHS` in
  `app/_lib/apple-app-site-association.ts`. Those patterns are the rows below whose `claimed` cell is
  `yes`.
- **Pinned by:** `app/_lib/apple-app-site-association.test.ts`. The claimed rows here must equal the
  constant exactly. Every claimed pattern must have a web fallback page. No claimed pattern may match a
  URL the iOS app opens in Safari.
- **Fail-closed:** the AASA is served only when `IOS_APP_TEAM_ID` is a real 10-character Team ID
  (`docs/ENVIRONMENT.md` §G). Until then the route returns 404 and **no** path below opens the app.
  Every path then behaves as a normal web link.

AASA wildcard semantics apply to the `claimed` patterns: `*` matches any run of characters, including
`/`, and `?` matches one character. A pattern such as `/book/*` would therefore also claim
`/book/billing`, `/book/settings` and `/book/admin/...`.

The iOS column is the `DeepLink` case that `Packages/CoreKit/Sources/CoreKit/Routing/DeepLink.swift`
parses at IOS base `fcb766b`. That file's doc table (`:8-20`) lists **11 rows** of universal links:
book, chapter, pair/accept, review, paywall, journey, event, library, profile[/*], engagement and
notifications. Only two of those have both an iOS parser case and a web page. Those two are claimed.
The rest are listed here as not claimed. Trimming the iOS doc table to match is iOS work (W6-NAV-IPAD-HOME).

| web path | minted by | web fallback | iOS DeepLink case at base fcb766b | claimed |
|---|---|---|---|---|
| `/pair/accept/{code}` | server: `app/app/api/book/me/pairs/invite/route.ts` (`inviteUrl`); iOS also uses the custom scheme `chapterflow://pair/accept/{code}` | `app/pair/accept/[code]/page.tsx` (interstitial) → `/book/pair-accept?code=` | `.pairAccept(code:)` (`parsePair`, exactly 3 segments) | yes: `/pair/accept/*` |
| `/review` | no https minter found at the bases (iOS widget and notifications use `chapterflow://review`) | `app/review/page.tsx` (interstitial) | `.review` | yes: `/review` |
| `/pair/{code}` | nothing now; invite links sent before the server moved to `/pair/accept/{code}` | `app/pair/[code]/route.ts` → `/book/pair-accept?code=` | `.unknown` (`parsePair` requires `accept`) | no |
| `/book/library/{bookId}[/chapter/{idOrNumber}]` | web app internal links (e.g. `components/progress/book-href.ts:22`) | `app/book/library/[bookId]/page.tsx`, `app/book/library/[bookId]/chapter/[chapterId]/page.tsx` | `.unknown` (3 or 5 segments; `parseBook` takes 2 or 4) | no |
| `/book/{bookId}/chapter/{n}` | iOS Handoff `webpageURL`: `ReadingFlowView.swift:163-164` | 307 → `/book/library/{bookId}/chapter/{n}` (`HANDOFF_CHAPTER_REDIRECT`, `lib/legal-urls.ts`) | `.chapter(bookId:chapter:)` | no |
| `/book/{bookId}` | none found | none (no page; `/book/library`, `/book/settings` etc. are real pages) | `.book(id:)` | no |
| `/gift/{code}` | none found at the backend base | `app/gift/[code]/page.tsx` (interstitial) → `/book/gift/{code}` | `.unknown` (OD-11 removed gift redemption) | no |
| `/ref/{code}` | server: `app/app/api/book/me/flow-points/route.ts:118`, `app/app/api/book/share/card/route.tsx:41` | `app/ref/[code]/route.ts` → `/ref` (`app/ref/page.tsx`, sets the attribution cookie) | `.unknown` (OD-11 cut referrals) | no |
| `/paywall` | none found | none (no page) | `.paywall` | no |
| `/journey/{id}` | none found | none (no page; the web page is `/book/journeys/{id}`) | `.journey(id:)` | no |
| `/event/{id}` | none found | none (no page; the web page is `/book/events/{id}`) | `.event(id:)` | no |
| `/library` | none found | none (no page) | `.library` | no |
| `/profile[/*]` | none found | none (no page; the web page is `/book/profile`) | `.profile` | no |
| `/engagement` | none found | none (no page) | `.engagement` | no |
| `/notifications` | none found | none (no page) | `.notifications` | no |

## Why each unclaimed row is unclaimed

- **`/pair/{code}`:** this is the older invite link. The server now mints `/pair/accept/{code}`, which is
  claimed, so new invites open the app. An invite expires after 7 days, so links in the old form stop
  mattering soon after the change. Until then they keep opening the web pairing flow. Both forms lead to
  the same web page, `/book/pair-accept?code={code}` (`app/pair/accept/[code]/page.test.tsx`).
- **`/book/library/...`:** the iOS parser has no case for this grammar. Also, `/book/library` (2
  segments) would parse as `.book(id: "library")`.
- **`/book/{bookId}/chapter/{n}`:** the iOS parser handles it. But no AASA pattern can claim it without
  claiming web pages too, because `*` crosses `/`: `/book/*/chapter/*` also matches
  `/book/library/{id}/chapter/{n}`. The 307 redirect is how this Handoff link opens on the web.
- **`/gift/*`, `/ref/*`:** removed or cut by OD-11.
- **The rest:** the web serves no page there, so a claimed link on a device without the app would 404.

## Owner question (CR2-unaudited-surfaces-and-residual-contract-03)

Which further paths should iOS claim? The recommended answer is to claim `/book/library/*`
once an iOS package teaches `DeepLink` that grammar and lands on the integration line. It is then
a one-constant change in `IOS_UNIVERSAL_LINK_PATHS`, plus a row flip here. The tests then require a
web fallback page for it, and require that it matches no Safari URL. `/pair/*` no longer needs a claim:
the server mints `/pair/accept/{code}`, which is already claimed. Claiming `/book/library/*` also
claims the Handoff redirect's destination (`/book/library/{bookId}/chapter/{n}`), which the
no-Safari-URL test counts as a URL the app opens in a browser. That test then fails by design, so the
same change must decide the Handoff path: for example, iOS mints the library URL directly, and the
redirect's destination stops being a Safari URL.

The iOS entitlement also lacks `webcredentials:app.chapterflow.ca`. Until W6-RELEASE-HYGIENE adds it,
password AutoFill stays unassociated even when this file serves the real Team ID.
