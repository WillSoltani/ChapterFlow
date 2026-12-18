# Legal pages and owned public URLs

**Copy status: PENDING OWNER APPROVAL (OD-21).** W2-BE-WEB-LEGAL drafted the Terms of Service, Privacy
Policy, Refund & Cancellation Policy and Code of Conduct text below for the owner to review. It is a
draft, not legal advice, and nobody has approved it. W8-BE-SHIP must not deploy it until the owner signs
off. On approval, change this line to `APPROVED <date> by <name>` in the same commit that sets the final
`LEGAL_TERMS_VERSION` (see "Changing the legal text" below).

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
   material changes through the app or by email. The owner decides the notice and sends it before the
   deploy that makes the new text live. Nothing in this repo sends it.

Current value: `LEGAL_TERMS_VERSION = "2026-10-01"`, set by W2-BE-WEB-LEGAL as the draft's date. Replace it
with the real effective date when the owner approves the copy.
