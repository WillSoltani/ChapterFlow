import type { Metadata } from "next";
import { LegalVersionNotice } from "@/app/legal/LegalVersionNotice";
import { LEGAL_ENTITY_NAME, LEGAL_TERMS_VERSION, SUPPORT_EMAIL } from "@/lib/legal-entity";
import { formatLegalEffectiveDate } from "@/lib/legal-urls";
import {
  PRICING,
  ANNUAL_TOTAL_AMOUNT,
  formatAmount,
  formatAmountWithCurrency,
} from "@/lib/pricing";

export const metadata: Metadata = {
  title: "Terms of Service | ChapterFlow",
  description: "Terms and conditions for using ChapterFlow.",
};

export default function TermsOfServicePage() {
  return (
    <article className="prose-legal">
      <h1
        className="text-[28px] md:text-[32px] font-bold tracking-tight mb-2"
        style={{ fontFamily: "var(--font-display)", color: "var(--text-heading)" }}
      >
        Terms of Service
      </h1>
      <p className="text-cf-body-sm mb-2" style={{ color: "var(--text-muted)" }}>
        Effective date: {formatLegalEffectiveDate(LEGAL_TERMS_VERSION)}
      </p>
      <LegalVersionNotice />

      <div className="space-y-8 text-cf-body leading-[1.75]" style={{ color: "var(--text-secondary)" }}>
        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            1. Acceptance of Terms
          </h2>
          <p>
            By accessing or using ChapterFlow (&quot;the Service&quot;), operated by {LEGAL_ENTITY_NAME}, a business
            registered in Nova Scotia, Canada (&quot;we&quot;, &quot;us&quot;, &quot;our&quot;), you agree to be bound
            by these Terms of Service. If you do not agree, do not use the Service.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            2. The ChapterFlow iOS App
          </h2>
          <p>
            The ChapterFlow iOS app is licensed to you under Apple&apos;s standard{" "}
            <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" className="underline" style={{ color: "var(--accent-cyan)" }}>Licensed Application End User License Agreement</a>,
            which applies to your use of the iOS app alongside these Terms.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            3. Account Registration
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>You must provide a valid email address to create an account.</li>
            <li>You are responsible for maintaining the security of your account credentials.</li>
            <li>You may not create multiple accounts to circumvent free-tier limitations.</li>
            <li>You must be at least 13 years of age to use the Service.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            4. Free and Pro Plans
          </h2>
          <p className="mb-3">ChapterFlow offers two tiers of access:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Free Plan:</strong> Access to up to {PRICING.freeBookLimit} complete books,
              Standard and Guided learning modes, and core features including quizzes, progress tracking, and Insight Points.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Pro Plan:</strong> Unlimited book access, all learning
              modes including Challenge mode, and enhanced features. On our website, Pro costs{" "}
              {formatAmountWithCurrency(PRICING.monthlyAmount)} per month, {formatAmount(PRICING.annualMonthlyAmount)} CAD/month
              billed annually ({formatAmount(ANNUAL_TOTAL_AMOUNT)}/year), or {formatAmount(PRICING.annualUpfrontAmount)} CAD/year paid upfront,
              and new website subscribers get a {PRICING.trialDays}-day free trial. In the iOS app, the price and any trial
              offer are shown in the App Store before you buy (Section 6).
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            5. Billing and Cancellation
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>This section covers Pro subscriptions bought on our website, which are billed through Stripe on a recurring monthly or annual basis. Subscriptions bought in the iOS app are covered by Section 6.</li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Auto-renewal:</strong> For a website subscription, a valid
              payment method is required to begin the {PRICING.trialDays}-day free trial. Your subscription renews automatically — the free trial
              converts to a paid subscription when it ends, and paid subscriptions renew each billing period — and
              your payment method is charged at the then-current price until you cancel.
            </li>
            <li>You may cancel your subscription at any time through the Billing section in Settings. Cancellation takes effect at the end of your current billing period.</li>
            <li>If you cancel a website subscription during the {PRICING.trialDays}-day free trial, you will not be charged.</li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>No refunds:</strong> Except where required by law or
              in the case of a duplicate charge or billing error, subscription fees are non-refundable, including the
              unused portion of an annual term. See our{" "}
              <a href="/legal/refund" className="underline" style={{ color: "var(--accent-cyan)" }}>Refund &amp; Cancellation Policy</a>.
            </li>
            <li>After cancellation, you retain access to your completed books and reading progress. To start new books beyond the free limit, you must resubscribe.</li>
            <li>We reserve the right to change pricing with 30 days&apos; notice. Existing subscribers remain on their current rate until their next renewal after the notice period.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            6. App Store Purchases
          </h2>
          <p className="mb-3">
            If you buy ChapterFlow Pro in the iOS app, the purchase is made through Apple&apos;s App Store, and Apple&apos;s
            terms for App Store purchases also apply:
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li>Payment for an App Store purchase is charged to your Apple ID account when you confirm it. The price is shown in the app before you buy.</li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Auto-renewal:</strong> The subscription renews automatically
              for the same period unless auto-renew is turned off at least 24 hours before the end of the current period.
              Your Apple ID account is charged for the renewal within the 24 hours before the end of the current period.
            </li>
            <li>You can manage your subscription or cancel it by turning off auto-renewal in your Apple ID account settings (on iPhone or iPad: Settings, then your name, then Subscriptions). Cancelling stops the next renewal; you keep Pro access until the end of the period you paid for.</li>
            <li>Refunds for App Store purchases are handled by Apple under its policies, and we cannot issue them. You can request one from Apple at reportaproblem.apple.com.</li>
            <li>Family Sharing is not offered for ChapterFlow subscriptions.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            7. License Keys
          </h2>
          <p>
            License keys grant time-limited Pro access. Each key is single-use and non-transferable. Attempting
            to share, resell, or reverse-engineer license keys is prohibited and may result in account suspension.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            8. Insight Points
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>Insight Points are earned through reading activities, quiz completion, referrals, and other in-app actions.</li>
            <li>Insight Points have no monetary value and cannot be exchanged for cash, transferred between accounts, or sold.</li>
            <li>Insight Points can be redeemed for in-app rewards such as bonus book slots and temporary Pro access passes.</li>
            <li>We reserve the right to adjust Insight Points balances or earning rates to maintain the integrity of the rewards system.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            9. Acceptable Use
          </h2>
          <p className="mb-3">You agree not to:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li>Create multiple accounts to exploit free book slots or referral bonuses.</li>
            <li>Use automated tools, bots, or scripts to interact with the Service.</li>
            <li>Attempt to access content or features you have not unlocked or paid for.</li>
            <li>Redistribute, republish, or commercially exploit any content from ChapterFlow.</li>
            <li>Interfere with or disrupt the Service or its infrastructure.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            10. Objectionable Content and Conduct
          </h2>
          <p className="mb-3">
            We have zero tolerance for objectionable content and abusive behaviour. You agree not to post or send
            content on ChapterFlow, including your display name, profile, and scenario submissions, that is hateful,
            harassing, threatening, sexually explicit, violent, or otherwise objectionable, or that infringes someone
            else&apos;s rights. Our <a href="/legal/conduct" className="underline" style={{ color: "var(--accent-cyan)" }}>Code of Conduct</a> sets out these rules.
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li>In the ChapterFlow app you can report another reader, and you can block them so they can no longer pair with you, nudge you, or send you gifts. You can also report a concern to{" "}
              <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.</li>
            <li>Every report is recorded for review by our moderators. We aim to review reports within 24 hours of when they are filed.</li>
            <li>If content or behaviour breaks these Terms or the Code of Conduct, we may remove the content and may suspend or terminate the account responsible.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            11. Content and Intellectual Property
          </h2>
          <p className="mb-3">
            ChapterFlow provides original educational summaries, scenarios, and quizzes inspired by ideas from
            published non-fiction books. All ChapterFlow-original content (summaries, examples, quiz questions,
            interface design) is owned by {LEGAL_ENTITY_NAME}. Original book content remains the property
            of its respective authors and publishers.
          </p>
          <p className="mb-3">
            <strong style={{ color: "var(--text-heading)" }}>Not affiliated:</strong> ChapterFlow&apos;s materials
            are original, transformative works of commentary and education. They are not the original books and are{" "}
            <strong style={{ color: "var(--text-heading)" }}>not authorized, endorsed, licensed, or sponsored</strong>{" "}
            by the authors or publishers of those books, and are not a substitute for reading the original works.
            Book titles, author names, and trademarks belong to their respective owners and are used only to
            identify the works discussed. If you believe content infringes your rights, see our{" "}
            <a href="/legal/copyright" className="underline" style={{ color: "var(--accent-cyan)" }}>Copyright &amp; Takedown Policy</a>.
          </p>
          <p>
            <strong style={{ color: "var(--text-heading)" }}>Your content:</strong> Your reading progress, notes,
            quiz responses, and scenario submissions are your data, subject to our{" "}
            <a href="/legal/privacy" className="underline" style={{ color: "var(--accent-cyan)" }}>Privacy Policy</a>.
            By submitting content such as scenarios, you grant {LEGAL_ENTITY_NAME} a non-exclusive,
            worldwide, royalty-free license to store, display, adapt, and distribute that content within the
            Service to operate and improve it; you retain ownership and may request its removal, and you confirm
            your submissions do not infringe anyone else&apos;s rights. You can export all your data at any time from
            Settings in JSON, CSV, or Markdown format.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            12. Limitation of Liability
          </h2>
          <p>
            ChapterFlow is provided &quot;as is&quot; without warranties of any kind, either express or implied. {LEGAL_ENTITY_NAME}
            shall not be liable for any indirect, incidental, special, consequential, or punitive damages arising
            from your use of or inability to use the Service, including but not limited to loss of data, loss of
            progress, or service interruptions. Our total liability for any claim shall not exceed the amount you
            paid for the Service in the 12 months preceding the claim.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            13. Termination
          </h2>
          <p>
            We may suspend or terminate your account if you violate these Terms, engage in abusive behavior, or
            exploit the Service in ways that harm other users or the platform.
          </p>
          <p className="mt-3">
            You may deactivate your account at any time from Settings. Deactivation preserves your data and you
            can reactivate by signing back in. You may also permanently delete your account from Settings.
            Deletion removes your data right away and can&apos;t be undone. A few records stay, as our{" "}
            <a href="/legal/privacy" className="underline" style={{ color: "var(--accent-cyan)" }}>Privacy Policy</a>{" "}
            explains. Alternatively, you can contact{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>{" "}
            for account-related requests.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            14. Changes to These Terms
          </h2>
          <p>
            We may update these Terms from time to time. Material changes will be communicated through the app
            or via email at least 14 days before taking effect. Continued use of ChapterFlow after changes
            constitutes acceptance of the updated Terms.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            15. Governing Law
          </h2>
          <p>
            These Terms are governed by the laws of the Province of Nova Scotia, Canada. Any disputes shall be
            resolved in the courts of Nova Scotia.
          </p>
        </section>

        <section>
          <h2 className="text-[21px] font-semibold mt-2 mb-3" style={{ color: "var(--text-heading)" }}>
            16. Contact
          </h2>
          <p>
            For questions about these Terms, contact us at{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.
          </p>
        </section>
      </div>
    </article>
  );
}
