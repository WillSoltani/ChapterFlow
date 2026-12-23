import type { Metadata } from "next";
import { LegalVersionNotice } from "@/app/legal/LegalVersionNotice";
import { LEGAL_TERMS_VERSION } from "@/lib/legal-entity";
import { formatLegalEffectiveDate } from "@/lib/legal-urls";

export const metadata: Metadata = {
  title: "Privacy Policy | ChapterFlow",
  description: "How ChapterFlow collects, uses, and protects your personal information.",
};

export default function PrivacyPolicyPage() {
  return (
    <article className="prose-legal">
      <h1
        className="text-[28px] md:text-[32px] font-bold tracking-tight mb-2"
        style={{ fontFamily: "var(--font-display)", color: "var(--text-heading)" }}
      >
        Privacy Policy
      </h1>
      <p className="text-cf-body-sm mb-2" style={{ color: "var(--text-muted)" }}>
        Effective date: {formatLegalEffectiveDate(LEGAL_TERMS_VERSION)}
      </p>
      <LegalVersionNotice />

      <div className="space-y-8 text-cf-body leading-[1.75]" style={{ color: "var(--text-secondary)" }}>
        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            1. Information We Collect
          </h2>
          <p className="mb-3">When you use ChapterFlow, we collect the following types of information:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong style={{ color: "var(--text-heading)" }}>Account information:</strong> Your email address and authentication credentials, managed through AWS Cognito. If you choose to sign in with Apple or Google instead, that provider shares an account identifier and your email address with us (Sign in with Apple can give us a private relay address instead).</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Reading activity:</strong> Which books and chapters you access, quiz scores, reading time, and chapter completion progress.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Notes, bookmarks, captures and reflections:</strong> Chapter notes you write, passages and takeaways you bookmark, captures you save from other apps, and the reflections you write. These are stored on our servers with your account so they are available on each device you sign in to.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Ask the Book:</strong> The questions you ask about a book. A question asked on its own (not as a follow-up) and its answer may be cached on our servers without your account details, so the same question from another reader can be answered from the cache.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Preferences:</strong> Your display settings, learning mode, reading goals, and notification preferences.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Gamification data:</strong> Insight Points balance, badge progress, streak data, and scenario submissions.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Safety records:</strong> If you block another reader, we store the block with your account. If you report someone, we store your report (the reason, any details you write, and what you reported) so a moderator can review it. Reports are kept for up to 365 days and are not deleted when the reporting account is deleted, so evidence of abuse cannot be erased by the person who filed it.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Device information:</strong> A randomly generated device identifier and coarse network information, used solely for abuse prevention.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Push notifications:</strong> If you allow notifications on your iPhone, iPad or browser, we store that device&apos;s push token so we can deliver them. Promotional push notifications need a separate opt-in: we send them only if you turn that setting on.</li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Payment information:</strong> Purchases made on our website are processed by Stripe. We store your Stripe customer ID and subscription status; your card details go to Stripe and never reach our servers.
              Purchases made in the iOS app are processed by Apple through the App Store. Apple shares transaction identifiers and subscription status with us so we can unlock Pro; Apple keeps your payment details, and we never see them.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Product records:</strong> While you use ChapterFlow, on our website or in the iOS app, our servers record key steps with your account:
              quiz attempts and results, chapters unlocked and books finished, plans you make to apply a chapter and how they went, scenarios you submit, Insight Points you earn or spend, referrals,
              and, when you set up your account, your email address and the goals, interests and books you choose.
              On our website they also cover badges, steps in the reader and in quizzes (such as changing the reading depth or opening an explanation), subscription changes, and attempts to redeem a license code.
              We use these records to understand how ChapterFlow is used, help you with support, and improve the product. They are kept whether or not Share Usage Analytics is on.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Optional analytics data:</strong> Usage analytics is off by default. If you turn on &quot;Share Usage Analytics&quot; in Settings, we also collect
              technical information such as screen dimensions, browser and device type, operating system, page load performance, and navigation patterns,
              along with statistics about your reading sessions.
              This data is used to understand product usage and improve ChapterFlow. It is not sold and is not used for third-party advertising. You can turn it off again at any time.
              In the iOS app, these analytics are likewise opt-in and off by default: the app sends its own usage events, such as the screens you open, only if you choose to share them.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Approximate location:</strong> When the app or website loads your profile, our servers derive an approximate (coarse) location, such as your country, region and city, from your IP address and our content-delivery network&apos;s edge headers, and show it back to you with your profile without storing it.
              We do not use GPS or access your device&apos;s precise location.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Stored location (analytics only):</strong> We store an approximate location (country, region, city, and approximate coordinates) only while Share Usage Analytics is on, together with your reading sessions and usage analytics. If it is off, we do not store location data.
              When we store a location and our network has not already provided one, your IP address may be sent to a third-party IP-geolocation provider, ipwho.is or ip-api.com, to resolve it.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            2. How We Use Your Information
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>To provide, maintain, and improve ChapterFlow&apos;s reading and learning features.</li>
            <li>To track your progress, badges, streaks, and Insight Points balance.</li>
            <li>To personalize your experience based on your chosen preferences and learning style.</li>
            <li>To process payments and manage your subscription: through Stripe for purchases on our website, and through Apple for purchases in the iOS app.</li>
            <li>To answer your Ask the Book questions, give feedback on your reflections, review scenario submissions, and narrate chapters aloud.</li>
            <li>To deliver the notifications you allowed.</li>
            <li>To detect and prevent abuse, including multi-account exploitation of free book slots.</li>
            <li>To send transactional emails related to your account (e.g., password resets, subscription confirmations).</li>
            <li>To improve product performance and user experience through product records and opt-in analytics data.</li>
            <li>
              To choose who gets an announcement from us, for example by plan, reading activity, or the country stored while Share Usage Analytics is on.
              An announcement is sent as a push notification only if you turned promotional notifications on, by email only if email is on in your notification settings, and in the app unless in-app notifications are off.
              We do not use this information for third-party advertising.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            3. Cookies and Local Storage
          </h2>
          <p className="mb-3">
            ChapterFlow uses a small number of cookies and browser local storage. For full details, see our{" "}
            <a href="/legal/cookies" className="underline" style={{ color: "var(--accent-cyan)" }}>Cookie Policy</a>.
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong style={{ color: "var(--text-heading)" }}>Authentication cookies:</strong> Secure, httpOnly cookies for your session tokens, plus a client-readable session expiry cookie for proactive session management.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Device cookie:</strong> A randomly generated device identifier for abuse prevention.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Referral cookie:</strong> Tracks referral attribution when you sign up through a friend&apos;s link.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Local storage:</strong> Your reading preferences, onboarding state, reader progress, theme selection, and chapter state are stored locally on your device for performance.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            4. Third-Party Services
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong style={{ color: "var(--text-heading)" }}>AWS Cognito:</strong> Authentication and account management.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>AWS (DynamoDB, S3, SES):</strong> Secure data storage, content delivery, and transactional email.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Stripe:</strong> Payment processing and subscription management for purchases made on our website.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Apple (App Store):</strong> Processes purchases and subscriptions made in the iOS app, and shares transaction identifiers and subscription status with us.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Anthropic:</strong> When you ask a question in Ask the Book, request feedback on a reflection, or submit your own scenario, the text you write is sent to Anthropic&apos;s API. For Ask the Book, earlier questions in the same conversation and the book content the question is about are sent with it; for reflections, the reflection text is sent to generate feedback; scenario submissions are sent for automated quality and safety review before they can be published. Don&apos;t include personal or sensitive information in what you write.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>ElevenLabs:</strong> Text-to-speech for chapter audio (a Pro feature). When you play a chapter&apos;s audio, the chapter text being read aloud is sent to ElevenLabs&apos; API to generate the audio. On our website, a short greeting containing your display name (or, if you haven&apos;t set one, a name taken from your sign-in account or the first part of your email address) is sent too; audio in the iOS app doesn&apos;t send your name. This happens only when we don&apos;t already have that audio stored.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Apple Push Notification service:</strong> Delivers notifications to the iOS app if you allow them, using your device&apos;s push token.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Web push:</strong> If you allow notifications in your browser, they are delivered through your browser&apos;s push service (for example Google, Mozilla, Apple or Microsoft, depending on your browser).</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Sign in with Apple and Google:</strong> Used only if you choose to sign in with one of them; that provider shares an account identifier and your email address with us.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>ipwho.is:</strong> An IP-geolocation provider used only while Share Usage Analytics is on, to derive an approximate (city-level) location from your IP address.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>ip-api.com:</strong> An IP-geolocation provider used only when you enable usage analytics, to derive an approximate (city-level) location from your IP address.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Cloudflare Turnstile:</strong> When enabled on our public book-request form, checks that a request comes from a person. It receives a verification token and your IP address.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Sentry:</strong> The iOS app can send crash reports and device diagnostics to Sentry so we can fix crashes. These reports are not linked to your account.</li>
          </ul>
          <p className="mt-3">We do not sell your personal information to third parties. We do not use third-party advertising or tracking services.</p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            5. Your Controls
          </h2>
          <p className="mb-3">You can manage your privacy preferences directly in ChapterFlow Settings:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong style={{ color: "var(--text-heading)" }}>Usage analytics:</strong> Off by default. Turn usage analytics (including approximate-location collection) on or off at any time. The product records described in section 1 are not part of this setting.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Personalized recommendations:</strong> Toggle personalized book and chapter recommendations.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Reading history:</strong> Choose whether your daily reading activity is tracked.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Data export:</strong> Download all your data — reading history, notes, bookmarks, quiz results, badges, product records, and any usage analytics and approximate-location telemetry we hold (collected while Share Usage Analytics is enabled) — in JSON, CSV, or Markdown format (the JSON export includes the individual product records and usage analytics; the Markdown export includes a summary).</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Account deactivation:</strong> Temporarily disable your account from Settings. Your data is preserved and you can reactivate by signing back in.</li>
            <li><strong style={{ color: "var(--text-heading)" }}>Account deletion:</strong> Permanently delete your account from Settings. You can also contact us at <a href="mailto:support@chapterflow.ca" className="underline" style={{ color: "var(--accent-cyan)" }}>support@chapterflow.ca</a>.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            6. Data Retention
          </h2>
          <p className="mb-3">
            We retain your account data — reading progress, notes, preferences, entitlements, and a summary of your
            product records and usage analytics — for as long as your account is active. If you cancel your subscription, your reading progress and preferences are
            preserved so you can resume if you return.
          </p>
          <p className="mb-3">
            Some high-volume records are kept only for a limited time and then deleted automatically:
            individual product records, usage analytics events, share activity, and operational logs are retained for
            approximately 18 months. Certain records are kept longer where the law requires it — for example, billing and
            tax records and fraud-prevention logs are retained for as long as needed to meet legal,
            accounting, and security obligations.
          </p>
          <p className="mb-3">
            If you deactivate your account, your data is preserved and your account becomes inactive until you sign back in.
          </p>
          <p className="mb-3">
            If you delete your account, on our website or in the iOS app, we delete your data right away: your sign-in
            and profile, reading progress, notes, bookmarks, captures, reflections, quiz results, points, badges and
            preferences, the scenarios you wrote, including published ones, your product records and usage analytics, your push
            tokens, the audio greeting that speaks your name, and your customer record at Stripe. If a part of this fails, the
            failure is recorded and our team finishes the deletion. Deletion can&apos;t be undone.
          </p>
          <p className="mb-3">These records stay after a deletion:</p>
          <ul className="list-disc pl-6 space-y-2 mb-3">
            <li>Records of refunds and payment disputes, for tax and accounting. They have no fixed end date.</li>
            <li>Safety reports, those you filed and those about you, as evidence of abuse, for up to 365 days.</li>
            <li>Operational records of failed payment or deletion steps, so we can correct them, for up to 18 months, and server logs for about one month.</li>
            <li>A record that the deletion took place. It holds a one-way code instead of your account identifier and has no fixed end date.</li>
            <li>Gift and license codes you bought or used, so a code can&apos;t be used twice. They hold your account identifier, which no longer leads to an account, and have no fixed end date.</li>
            <li>Entries that belong to other readers&apos; accounts, such as a block they placed or a notification they received. They hold your account identifier and stay for as long as those accounts keep them.</li>
            <li>Notes of plan changes our team made to your account by hand: your account identifier, the change and the reason for it. They have no fixed end date.</li>
            <li>Book requests you sent through our public form, with the email address you gave. They have no fixed end date.</li>
            <li>If email to you bounced or was reported as spam, your address on our do-not-send list, so we don&apos;t write to it again. It has no fixed end date.</li>
            <li>Technical records that expire by themselves: a marker that your account is closed, for 24 hours; markers with your account identifier that count a book&apos;s daily readers or prevent a notice from being sent twice, for up to 8 days; and questions you asked in Ask the Book, stored with their answers but without your account identifier, for up to 30 days. Their removal can take a few days longer.</li>
            <li>Automatic database backups, which expire after up to 35 days.</li>
          </ul>
          <p>
            Stripe and Apple keep their own records of purchases you made through them. If you can&apos;t sign in to
            delete your account, contact us at{" "}
            <a href="mailto:support@chapterflow.ca" className="underline" style={{ color: "var(--accent-cyan)" }}>support@chapterflow.ca</a>.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            7. Security
          </h2>
          <p>
            We use industry-standard security measures including encrypted connections (HTTPS), httpOnly secure
            cookies, hashed device identifiers, and server-enforced access controls. Card details for website
            purchases go directly to Stripe, and App Store payments are handled by Apple; neither reaches our servers.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            8. Changes to This Policy
          </h2>
          <p>
            We may update this Privacy Policy from time to time. Material changes will be communicated through
            the app or via email. Continued use of ChapterFlow after changes constitutes acceptance of the
            updated policy.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            9. Email &amp; Communications
          </h2>
          <p className="mb-3">We send two kinds of email:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Essential account email</strong> (transactional) — for example, authentication, billing receipts,
              trial-ending notices, and important account or security messages. These are required to operate your
              account and cannot be unsubscribed from while your account is active.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Optional engagement email</strong> — for example, reading reminders, streak nudges, the weekly
              digest, achievement notifications, and announcements. You can turn these on or off at any time in Settings, or use
              the one-click unsubscribe link in any such email.
            </li>
          </ul>
          <p className="mt-3">
            Engagement emails identify the sender and include a working unsubscribe mechanism, consistent with
            Canada&apos;s Anti-Spam Legislation (CASL) and similar laws. We never sell your email address.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            10. Contact Us
          </h2>
          <p>
            ChapterFlow is operated by SiliconX Software Solutions (Nova Scotia, Canada). If you have questions
            about this Privacy Policy or your personal data, contact us at{" "}
            <a href="mailto:support@chapterflow.ca" className="underline" style={{ color: "var(--accent-cyan)" }}>support@chapterflow.ca</a>.
          </p>
        </section>
      </div>
    </article>
  );
}
