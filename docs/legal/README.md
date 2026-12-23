# Legal pages and owned public URLs

**Copy status: APPROVED 2026-12-23 by WillSoltani (OD-21).** The owner approved the Terms of Service,
Privacy Policy, Refund & Cancellation Policy and Code of Conduct, the text of the pages listed below, as
written on 2026-12-17; on 2026-12-18 the sentence under each effective date that says which version covers
which accounts (`app/legal/LegalVersionNotice.tsx`); and on 2026-12-23 the later changes to the Terms of
Service, the Privacy Policy and the Data rights page: what deleting an account erases, which records stay,
and what is recorded with an account. W2-BE-WEB-LEGAL drafted the pages; none of it is legal advice. The
commit that recorded the 2026-12-18 approval set the final `LEGAL_TERMS_VERSION` (see "Changing the legal
text" below); the changes to the Terms and the Privacy Policy approved on 2026-12-23 take effect on that
same date, so it did not move. The Data rights page types its own date. After any later change to the text,
put the new approval date and name on this line in the same commit that sets the new version.

## Owned URLs

Every URL the iOS app, App Store Connect or support mail points at. All of them behave the same on
`app.chapterflow.ca`, `chapterflow.ca` and `www.chapterflow.ca` (one CloudFront distribution). The
redirects are declared once in `lib/legal-urls.ts` (`PUBLIC_WEB_URLS`) and served by `next.config.ts`
`redirects()` as same-origin 307s.

`tests/public-web-urls.test.ts` ("every URL path listed in docs/legal/README.md resolves") reads this
table. For each row it follows the real `redirects()` (at most one same-origin 307 hop) to the Reaches
path, and it checks that the rendering file is the page that serves that path. A row whose URL stops
resolving fails the test.

| Name | URL | Reaches | Rendering file | Owner |
|---|---|---|---|---|
| Terms of Service | `/terms` | `/legal/terms` | `app/legal/terms/page.tsx` | Owner approves the copy (OD-21) |
| Privacy Policy | `/privacy` | `/legal/privacy` | `app/legal/privacy/page.tsx` | Owner approves the copy (OD-21) |
| Support | `/support` | `/contact` | `app/contact/page.tsx` | Owner staffs the support inbox (OD-18) |
| Billing | `/account/billing` | `/book/billing` | `app/book/billing/page.tsx` | Web app (sign-in required) |
| Account | `/account` | `/book/billing` | `app/book/billing/page.tsx` | Web app (sign-in required) |
| Code of Conduct | `/legal/conduct` | `/legal/conduct` | `app/legal/conduct/page.tsx` | Owner approves the copy (OD-20, OD-21) |
| Refund & Cancellation Policy | `/legal/refund` | `/legal/refund` | `app/legal/refund/page.tsx` | Owner approves the copy (OD-21) |
| App Store Connect Privacy Policy URL | `https://app.chapterflow.ca/privacy` | `/legal/privacy` | `app/legal/privacy/page.tsx` | Owner enters it in App Store Connect (OD-26) |
| App Store Connect Support URL | `https://app.chapterflow.ca/support` | `/contact` | `app/contact/page.tsx` | Owner enters it in App Store Connect (OD-26) |

The full table, including the iOS callers of each URL, is `PUBLIC_WEB_URLS` in `lib/legal-urls.ts`.

## Who receives personal data

`lib/privacy-processors.ts` lists every outbound processor, and the Privacy Policy must name each one.
`tests/legal-copy.contract.test.ts` re-derives the processors the code calls from source markers (SDK
imports, outbound hosts, server `fetch()` and socket sites, runtime dependencies, and the browser CSP).
It fails when the code calls a processor the inventory does not list, or when the page leaves one out.
iOS-only processors (Sentry) are listed with the iOS file that calls them, because this repo cannot
see them.

## Changing the legal text

`LEGAL_TERMS_VERSION` in `lib/legal-entity.ts` identifies the text a user accepted. The Terms, Privacy,
Code of Conduct and Refund pages print it as their effective date (`formatLegalEffectiveDate` in
`lib/legal-urls.ts`), so no page hand-types a date. `tests/legal-copy.contract.test.ts` ("legal effective
dates derive from LEGAL_TERMS_VERSION") pins that.

To change the Terms, Privacy Policy, Code of Conduct or Refund policy:

1. Edit the page copy. If a processor changes, update `lib/privacy-processors.ts` and the Privacy Policy
   together. The contract test fails until both agree with the code.
2. Set `LEGAL_TERMS_VERSION` to the date the new text takes effect, as `YYYY-MM-DD`, and change nothing
   else in `lib/legal-entity.ts`.
3. Expect the consent effect. `GET /app/api/book/me/terms` reports `requiresTermsAcceptance: true`, and
   `requiresConductAcceptance: true`, for every account whose stored version differs from the new one,
   until the user accepts again. `POST /app/api/book/me/terms` records consent only at the current version.
   Any other version gets `409 terms_version_mismatch`.
4. Tests must import `LEGAL_TERMS_VERSION`, never repeat its literal value. Run `npm run verify`.
5. Notice is an owner step. The Terms ("Changes to These Terms") promise at least 14 days' notice of
   material changes through the app or by email. The owner decides the notice and sends it at least 14 days
   before the effective date. With an effective date in the future, that can be after the deploy that
   publishes the new text. Nothing in this repo sends it.

Current value: `LEGAL_TERMS_VERSION = "2027-01-15"`, the date the approved text takes effect.

That date keeps the Terms' promise only if two owner steps happen at least 14 days before it, that is on or
before 2027-01-01: the text is published (the production deploy) and the notice in step 5 is sent. A future
date on the page is not that notice. If either would be later, move the date first and deploy afterwards.
Moving it after a deploy changes the version that accounts have already accepted.

Because the date can be in the future, each of the four pages shows one sentence directly under it
(`app/legal/LegalVersionNotice.tsx`): the version applies from sign-up to accounts created after it was
published, the previous version applies to earlier accounts until the effective date, and the support
address gives a copy of the previous version. The site does not publish earlier versions, so a request for
one is answered from this repository's history of the page. The sentence is approved copy;
`tests/legal-copy.contract.test.ts` pins it word for word and keeps it off the pages that do not print
`LEGAL_TERMS_VERSION`.

`tests/public-web-urls.test.ts` pins the approval line and this value. It also requires the date to be at
least 14 days after the approval date, which is the earliest date that could keep the promise. No test can
see when the text was published or the notice was sent.
