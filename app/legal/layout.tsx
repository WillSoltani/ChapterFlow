import Link from "next/link";
import { CHAPTERFLOW_NAME } from "@/app/_lib/chapterflow-brand";

/**
 * Plain legal chrome (V2-01).
 *
 * `/terms` and `/privacy` redirect here (LEGAL_REDIRECTS in lib/legal-urls.ts),
 * so these are the pages a reader reaches from a store listing or an in-app
 * link. They are documents, not marketing: no site navigation, no marketing
 * footer and no night-field masthead. Just the brand as a way home, a way back
 * to the hub, and the paper folio. Each legal page owns its own h1 and copy.
 */
export default function LegalLayout({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="cf-legal-scope min-h-screen"
      style={{ background: "var(--cf-page-bg)", color: "var(--cf-text-2)" }}
    >
      <header className="mx-auto flex w-full max-w-3xl items-center justify-between gap-4 px-4 py-5 sm:px-6">
        <Link
          href="/"
          aria-label={`${CHAPTERFLOW_NAME} home`}
          className="inline-flex min-h-11 items-center rounded-lg text-cf-body-lg font-semibold underline-offset-4 hover:underline"
          style={{ color: "var(--cf-text-1)" }}
        >
          {CHAPTERFLOW_NAME}
        </Link>
        <Link
          href="/legal"
          className="inline-flex min-h-11 items-center rounded-lg text-cf-body-sm font-medium underline-offset-4 hover:underline"
          style={{ color: "var(--cf-text-soft)" }}
        >
          Legal &amp; policies
        </Link>
      </header>
      <main id="main" tabIndex={-1} className="focus:outline-none">
        <section
          aria-label="Legal documents"
          className="cf-paper-folio relative mx-auto mb-20 w-[calc(100%-2rem)] max-w-3xl rounded-[2rem] px-6 py-10 sm:w-[calc(100%-3rem)] sm:px-10 sm:py-14 lg:px-14"
        >
          {children}
        </section>
      </main>
    </div>
  );
}
