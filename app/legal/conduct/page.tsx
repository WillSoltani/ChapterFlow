import type { Metadata } from "next";
import Link from "next/link";
import { LegalVersionNotice } from "@/app/legal/LegalVersionNotice";
import { LEGAL_TERMS_VERSION, SUPPORT_EMAIL } from "@/lib/legal-entity";
import { formatLegalEffectiveDate } from "@/lib/legal-urls";

export const metadata: Metadata = {
  title: "Code of Conduct | ChapterFlow",
  description: "What is not allowed on ChapterFlow, and how to report or block another reader.",
};

// Every moderation claim on this page is limited to what docs/MODERATION.md
// documents: report and block in the app, a 24-hour review target (an aim,
// flagged on the admin queue, not enforced automatically), and account action
// taken by a moderator. Pinned by tests/legal-copy.contract.test.ts.
export default function CodeOfConductPage() {
  return (
    <article className="prose-legal">
      <h1
        className="text-3xl font-bold tracking-tight mb-2"
        style={{ fontFamily: "var(--font-display)", color: "var(--text-heading)" }}
      >
        Code of Conduct
      </h1>
      <p className="text-cf-body-sm mb-2" style={{ color: "var(--text-muted)" }}>
        Effective date: {formatLegalEffectiveDate(LEGAL_TERMS_VERSION)}
      </p>
      <LegalVersionNotice />

      <div className="space-y-8 text-cf-body leading-[1.75]" style={{ color: "var(--text-secondary)" }}>
        <section>
          <p>
            ChapterFlow is a place to read, learn, and share progress with other readers. This Code applies to
            everything you share or send on ChapterFlow, including your display name, your profile, reading-pair
            activity such as nudges and gifts, and scenario submissions. It is part of our{" "}
            <Link href="/legal/terms" className="underline" style={{ color: "var(--accent-cyan)" }}>Terms of Service</Link>.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            1. Zero tolerance
          </h2>
          <p className="mb-3">
            We have zero tolerance for objectionable content and abusive behaviour. Do not post or send anything that:
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li>Harasses, bullies, threatens, or intimidates another person.</li>
            <li>Attacks people for who they are, such as their race, ethnicity, nationality, religion, gender, sexual orientation, disability, or age.</li>
            <li>Is sexually explicit, or shows or encourages violence or self-harm.</li>
            <li>Impersonates someone else, or shares another person&apos;s private information.</li>
            <li>Is spam, a scam, or otherwise misleading.</li>
            <li>Infringes someone else&apos;s rights or breaks the law.</li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            2. Report and block
          </h2>
          <ul className="list-disc pl-6 space-y-2">
            <li>
              In the ChapterFlow app you can report another reader, and you can block them. A block works in both
              directions: neither of you can pair with, nudge, or send a gift to the other, and an active reading pair
              between you ends.
            </li>
            <li>
              You can also report a concern by email to{" "}
              <a href={`mailto:${SUPPORT_EMAIL}`} className="underline" style={{ color: "var(--accent-cyan)" }}>{SUPPORT_EMAIL}</a>.
            </li>
          </ul>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            3. What happens after a report
          </h2>
          <p>
            Every report is recorded for review by our moderators. We aim to review reports within 24 hours of when
            they are filed, and a moderator decides whether the report needs action.
          </p>
        </section>

        <section>
          <h2 className="text-lg font-semibold mb-3" style={{ color: "var(--text-heading)" }}>
            4. Consequences
          </h2>
          <p>
            If content or behaviour breaks this Code or our Terms of Service, we may remove the content and may suspend
            or terminate the account responsible.
          </p>
        </section>
      </div>
    </article>
  );
}
