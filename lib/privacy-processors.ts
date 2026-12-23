/**
 * Outbound processor inventory (W2-BE-WEB-LEGAL, NL-app-store-submission-08).
 *
 * Every external service that receives personal data from ChapterFlow, the
 * web app and API in this repo AND the iOS app. The Privacy Policy
 * (app/legal/privacy/page.tsx) must name every entry. That is pinned by
 * tests/legal-copy.contract.test.ts, which also re-derives the set the code
 * actually calls from source markers (SDK imports, outbound hosts, server
 * fetch sites, the browser CSP) and fails when:
 *   - a marker is found whose processor has no entry here, or
 *   - an entry with `evidence: "code"` has no marker in the code, or
 *   - an external host, runtime dependency or server fetch site appears that
 *     the test has not classified.
 *
 * Entries with `evidence: "ios"` are processors only the iOS app talks to; the
 * backend cannot see them, so the entry cites the iOS source instead.
 *
 * Client-safe: pure data, no imports.
 */

export type PrivacyProcessorId =
  | "aws"
  | "anthropic"
  | "ipwho"
  | "ip-api"
  | "elevenlabs"
  | "apns"
  | "web-push"
  | "app-store"
  | "sign-in-with-apple"
  | "google-sign-in"
  | "stripe"
  | "cloudflare-turnstile"
  | "sentry";

export type PrivacyProcessorSurface = "web" | "server" | "ios";

export interface PrivacyProcessor {
  readonly id: PrivacyProcessorId;
  /** The name the Privacy Policy uses. Every string here must appear on the page. */
  readonly pageNames: readonly string[];
  /** What the processor does for ChapterFlow. */
  readonly role: string;
  /** What personal data reaches it. */
  readonly dataSent: string;
  /** When it is used, or null when it is always in use. */
  readonly condition: string | null;
  readonly surfaces: readonly PrivacyProcessorSurface[];
  /** "code": a marker in this repo proves the call. "ios": only the iOS app calls it. */
  readonly evidence: "code" | "ios";
  /** For `evidence: "ios"`: the iOS source that makes the call. */
  readonly iosSource?: string;
}

export const PRIVACY_PROCESSORS: readonly PrivacyProcessor[] = [
  {
    id: "aws",
    pageNames: ["AWS"],
    role: "Hosting, sign-in (Cognito), data storage (DynamoDB, S3), transactional email (SES), monitoring",
    dataSent: "All account and product data ChapterFlow stores, plus email delivery",
    condition: null,
    surfaces: ["web", "server", "ios"],
    evidence: "code",
  },
  {
    id: "anthropic",
    pageNames: ["Anthropic"],
    role: "AI model for Ask the Book, reflection feedback and scenario review",
    dataSent:
      "Ask the Book questions with the chapter context they are about, reflection text sent for feedback, and scenario submissions",
    condition: "Only when you use one of those features",
    surfaces: ["server"],
    evidence: "code",
  },
  {
    id: "ipwho",
    pageNames: ["ipwho.is"],
    role: "IP geolocation",
    dataSent: "Your IP address",
    condition: "Only while Share Usage Analytics is on, when our network has not already supplied a location",
    surfaces: ["server"],
    evidence: "code",
  },
  {
    id: "ip-api",
    pageNames: ["ip-api.com"],
    role: "IP geolocation",
    dataSent: "Your IP address",
    condition: "Only while Share Usage Analytics is on, when our network has not already supplied a location",
    surfaces: ["server"],
    evidence: "code",
  },
  {
    id: "elevenlabs",
    pageNames: ["ElevenLabs"],
    role: "Text-to-speech for audio narration",
    // audio/route.ts sends narration text to api.elevenlabs.io. The stitched
    // stream the website plays also sends getUserGreetingScript(userName, …)
    // ("Good morning, <display name>."); ?mode=plan, which the iOS app plays,
    // carries no name.
    dataSent: "Narration text and, for the personal greeting on the website, your display name",
    condition: "Only when you play audio narration",
    surfaces: ["server"],
    evidence: "code",
  },
  {
    id: "apns",
    pageNames: ["Apple Push Notification service"],
    role: "Delivers push notifications to the iOS app",
    dataSent: "Your device's push token and the notification content",
    condition: "Only if you allow notifications on your iPhone or iPad",
    surfaces: ["server", "ios"],
    evidence: "code",
  },
  {
    id: "web-push",
    pageNames: ["your browser's push service"],
    role: "Delivers web push notifications",
    dataSent: "Your browser's push subscription and the notification content",
    condition: "Only if you allow notifications in your browser",
    surfaces: ["server", "web"],
    evidence: "code",
  },
  {
    id: "app-store",
    pageNames: ["App Store"],
    role: "Processes in-app purchases and subscriptions bought in the iOS app",
    dataSent: "Apple shares transaction identifiers and subscription status with us; Apple holds the payment details",
    condition: "Only for purchases made in the iOS app",
    surfaces: ["server", "ios"],
    evidence: "code",
  },
  {
    id: "sign-in-with-apple",
    pageNames: ["Sign in with Apple"],
    role: "Optional sign-in provider",
    dataSent: "Apple shares an account identifier and, if you allow it, your email address",
    condition: "Only if you choose to sign in with Apple",
    surfaces: ["web", "server", "ios"],
    evidence: "code",
  },
  {
    id: "google-sign-in",
    pageNames: ["Google"],
    role: "Optional sign-in provider",
    dataSent: "Google shares an account identifier and your email address",
    condition: "Only if you choose to sign in with Google",
    surfaces: ["web", "server", "ios"],
    evidence: "code",
  },
  {
    id: "stripe",
    pageNames: ["Stripe"],
    role: "Processes purchases and subscriptions bought on the website",
    dataSent: "Your email address and payment details you enter at Stripe checkout",
    condition: "Only for purchases made on the website",
    surfaces: ["web", "server"],
    evidence: "code",
  },
  {
    id: "cloudflare-turnstile",
    pageNames: ["Cloudflare Turnstile"],
    role: "Bot check on the public book-request form",
    dataSent: "A verification token and your IP address",
    condition: "Only when the check is enabled for that form",
    surfaces: ["server"],
    evidence: "code",
  },
  {
    id: "sentry",
    pageNames: ["Sentry"],
    role: "Crash diagnostics for the iOS app",
    dataSent: "Crash reports and device diagnostics, not linked to your account",
    condition: "Only from the iOS app",
    surfaces: ["ios"],
    evidence: "ios",
    iosSource: "Packages/CoreKit/Sources/CoreKit/Crash/SentryCrashReporter.swift (iOS base fcb766b)",
  },
];
