import type { Metadata } from "next";
import { SUPPORT_EMAIL } from "@/lib/legal-entity";

export const metadata: Metadata = {
  title: "Your Data Rights | ChapterFlow",
  description:
    "How to access, export, correct, delete your ChapterFlow data, and withdraw consent.",
};

export default function DataRightsPage() {
  return (
    <article className="prose-legal">
      <h1
        className="text-[28px] md:text-[32px] font-bold tracking-tight mb-2"
        style={{ fontFamily: "var(--font-display)", color: "var(--text-heading)" }}
      >
        Your Data Rights
      </h1>
      <p className="text-cf-body-sm mb-10" style={{ color: "var(--text-muted)" }}>
        Effective date: June 10, 2026
      </p>

      <div className="space-y-8 text-cf-body leading-[1.75]" style={{ color: "var(--text-secondary)" }}>
        <section>
          <p>
            You control your personal data on ChapterFlow. Once you&apos;re signed in, you can exercise most rights
            yourself from{" "}
            <a href="/book/settings" className="underline" style={{ color: "var(--accent-cyan)" }}>Settings</a>{" "}
            (if you&apos;re signed out, opening Settings prompts you to sign in first). You don&apos;t need an account to
            reach us — to make a request without signing in, or for anything Settings doesn&apos;t cover, email{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.
            This page summarizes how; see our{" "}
            <a href="/legal/privacy" className="underline" style={{ color: "var(--accent-cyan)" }}>Privacy Policy</a>{" "}
            for full detail.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Access &amp; export
          </h2>
          <p>
            Download your data anytime from Settings in JSON, CSV, or Markdown format. The export includes your
            profile, settings, entitlement, reading progress and history, completed chapters, quiz and badge
            records, saved books, and Insight Points. The product records described in section 1 of our Privacy Policy
            are included too, with any usage analytics and approximate-location telemetry we hold for you (collected
            while &quot;Share Usage Analytics&quot; is enabled): the JSON export contains a summary and
            the individual records, and the Markdown export contains the summary. If an export is marked as incomplete,
            ask us for the rest at{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Correct your information
          </h2>
          <p>
            Update your display name, reading preferences, goals, and other profile details directly in Settings.
            If something you can&apos;t edit is inaccurate, contact us and we&apos;ll correct it.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Deactivate or delete
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Deactivate</strong> from Settings to pause your
              account. Your data is preserved and you can reactivate by signing back in.
            </li>
            <li>
              <strong style={{ color: "var(--text-heading)" }}>Delete</strong> from Settings to permanently delete
              your account and your data. This happens right away and can&apos;t be undone. A few records stay, such
              as records of refunds; section 6 of our Privacy Policy lists them and says how long each is kept. If
              you can&apos;t sign in, email{" "}
              <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Withdraw consent
          </h2>
          <p>
            You can turn off &quot;Share Usage Analytics&quot; (including approximate-location collection) and unsubscribe
            from non-essential emails at any time in Settings, or use the unsubscribe link in any reminder email.
            You may still receive essential account emails (for example, billing and security notices).
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Data retention
          </h2>
          <p>
            We keep your data for as long as your account is active and as needed for the purposes described in our
            Privacy Policy, or as required to meet legal, tax, and accounting obligations. When you delete your
            account, your data is deleted right away; section 6 of our Privacy Policy lists the records that stay
            and for how long.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            Making a request
          </h2>
          <p>
            Email{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>{" "}
            from your account email. We may need to verify your identity before acting on a request, and we&apos;ll
            respond as promptly as we can.
          </p>
        </section>
      </div>
    </article>
  );
}
