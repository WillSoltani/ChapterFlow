# iOS post-launch runbook

What to do once the iOS app is on the App Store. This file only points at procedures that already exist,
and each section names the document or code it comes from. Where a procedure does not exist yet, this file
says so instead of describing one. ChapterFlow is solo-operated, so the owner is the only on-call
(`docs/OPERATIONS.md` "On-call & escalation").

## 1. Crash reports: not available until the Sentry DSN is provisioned

The iOS app reports crashes through Sentry (`Packages/CoreKit/Sources/CoreKit/Crash/SentryCrashReporter.swift`
in the iOS repo). Crash reports are not linked to the user's account (OD-15).

**The Sentry DSN is not provisioned (NL-release-pipeline-08).** The build has no `SENTRY_DSN`, and no build
step uploads dSYMs. Until the owner creates the Sentry project and supplies the DSN and an auth token
(OD-03), no crash report reaches Sentry, and there is no crash dashboard to triage. No Sentry triage
procedure exists yet. Write one in this section when W8 provisions the DSN.

Until then, the only crash signal is Apple's. App Store Connect and Xcode Organizer show crash logs from
users who chose to share diagnostics with developers. That is Apple's tooling, not a ChapterFlow
procedure, and it covers only those users.

## 2. Backend incidents

The iOS app calls the same backend as the web app (`https://app.chapterflow.ca/app/api`), so backend
incidents follow the existing operations docs:

- Health checks: `GET /api/health` and `GET /api/health?deep=1` (`docs/OPERATIONS.md` §3).
- Alarms: each CloudWatch alarm has one row in the per-alarm runbook (`docs/OPERATIONS.md` §4).
- Deploy and rollback: deploy through GitHub Actions only, and roll back by re-running `Deploy` on the last
  known-good commit (`docs/OPERATIONS.md` §5, `docs/CI_CD.md` §5). DynamoDB and S3 are retained and are not
  rolled back.

## 3. User reports and blocks (moderation)

Follow the runbook in `docs/MODERATION.md` ("Runbook: who is alerted, and how to work the queue"):

- Each new report emails `MODERATION_ALERT_EMAIL`, or the support address when that is unset.
- Work the queue at `/book/admin/reports`. The target response time is 24 hours from filing. The page
  flags overdue reports, but nothing enforces the target automatically.
- Check the `received` tab periodically even when alerts seem to work. Watch CloudWatch for
  `moderation_report_alert_skipped` and `moderation_report_alert_failed`.
- After each deploy, file one report and confirm that the alert email arrives.

The Terms and the Code of Conduct (`/legal/conduct`) promise exactly this: report and block in the app, and
a 24-hour review aim.

## 4. Public URLs and universal links after a deploy

- The URLs the app and App Store Connect use (Terms, Privacy, Support, Billing, Conduct) are listed with
  their pages in `docs/legal/README.md`. `tests/public-web-urls.test.ts` resolves each one.
- The Apple App Site Association file serves only when `IOS_APP_TEAM_ID` holds a valid Team ID. Otherwise
  it returns 404 `no-store`, and no universal link opens the app (`docs/ios/UNIVERSAL-LINKS.md`,
  `docs/ENVIRONMENT.md` §G). After a deploy, open
  `https://app.chapterflow.ca/.well-known/apple-app-site-association` and
  `https://chapterflow.ca/.well-known/apple-app-site-association`. Each should return 200 JSON whose `appID`
  is `<TeamID>.com.chapterflow.ios`.

## 5. Subscriptions and refunds

- App Store subscribers manage, cancel and get refunds through Apple (Terms "App Store Purchases", Refund
  policy). ChapterFlow cannot issue App Store refunds.
- Web subscribers use the Stripe portal from `/book/billing` or `/book/settings`. A failed Stripe webhook
  raises `StripeWebhookFailureAlarm` (`docs/OPERATIONS.md` §4).

## 6. Changing legal text

Follow "Changing the legal text" in `docs/legal/README.md`. After `LEGAL_TERMS_VERSION` changes, the terms
status route reports that acceptance is required for every account whose stored version differs from it,
or that has none. The iOS
app asks during first-run setup, and asks for the Code of Conduct before pairing or submitting a scenario.
The web app does not ask an existing account again.

## 7. Owner-only steps

Only the owner can do these. This repo prepares everything around them.

| Step | Decision | Without it |
|---|---|---|
| Create the Sentry project; supply the DSN and a dSYM-upload auth token | OD-03, NL-release-pipeline-08 | No crash reports (section 1) |
| Supply the Apple Team ID as `IOS_APP_TEAM_ID` for the deploy | OD-04 | The AASA returns 404; no universal links |
| Send the change notice for the approved Terms, Privacy, Refund and Conduct copy, at least 14 days before its effective date | OD-21 | Users do not get the notice the Terms promise |
| Name and staff the moderation inbox; confirm SES production access for `chapterflow.ca` | OD-20 | Report alerts may not be delivered |
| Enter the App Store Connect privacy and support URLs from `docs/legal/README.md` | OD-26 | The App Store listing is incomplete |
| Trigger and approve each production deploy | OD-06 | Nothing ships |
| Set the alert email and pager variables before deploying | `docs/OPERATIONS.md` §5 | Those alarm channels are deleted at synth |
| Supply content-rights evidence for the catalog (`docs/legal/CONTENT-RIGHTS.md`) | OD-22 | Guideline 5.2 risk stays open |
