"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { Button } from "@/app/book/components/ui/Button";
import { useBookEntitlements } from "@/app/book/hooks/useBookEntitlements";
import { fetchBookJson, handleReauthRequired } from "@/lib/client/book-api";
import {
  BILLING_PORTAL_ROUTE,
  BILLING_VIEW_PATH,
  SUPPORT_PATH,
  buildBillingView,
  describePortalFailure,
  portalUrlFrom,
} from "./billing-view-core";

/**
 * Billing management (/book/billing, reached from /account/billing and
 * /account). Every decision comes from billing-view-core.ts; this component
 * only renders it and performs the two side effects: opening the Stripe portal
 * and retrying the entitlements load. It never offers a purchase.
 */
export function BillingManagementClient() {
  const { billingState, refetch } = useBookEntitlements(true);
  const view = buildBillingView(billingState);
  const [portalPending, setPortalPending] = useState(false);
  const [portalError, setPortalError] = useState<string | null>(null);

  const openPortal = useCallback(async () => {
    if (portalPending) return;
    setPortalError(null);
    setPortalPending(true);
    try {
      const payload = await fetchBookJson<unknown>(BILLING_PORTAL_ROUTE, { method: "POST" });
      const url = portalUrlFrom(payload);
      if (!url) {
        setPortalError("The billing portal link wasn't available. Please try again.");
        setPortalPending(false);
        return;
      }
      // Keep the button busy until the browser leaves for Stripe; restore it if
      // navigation has not happened after a few seconds.
      window.location.assign(url);
      window.setTimeout(() => setPortalPending(false), 8000);
    } catch (error) {
      const failure = describePortalFailure(error);
      if (failure.kind === "reauth") {
        // The portal needs a sign-in from the last 10 minutes: forced re-login,
        // then back here so the user can press Manage billing again.
        if (handleReauthRequired(error, BILLING_VIEW_PATH)) return;
      }
      setPortalError(
        failure.kind === "error" ? failure.message : "Please sign in again to manage billing.",
      );
      setPortalPending(false);
    }
  }, [portalPending]);

  return (
    <main
      id="main"
      tabIndex={-1}
      className="min-h-screen focus:outline-none"
      style={{ background: "var(--cf-page-bg)", color: "var(--cf-text-2)" }}
    >
      <div className="mx-auto w-full max-w-xl px-4 py-10 sm:py-16">
        <Link
          href="/book/settings"
          className="text-cf-body-sm font-medium underline-offset-4 hover:underline"
          style={{ color: "var(--cf-text-soft)" }}
        >
          ← Settings
        </Link>
        <h1 className="mt-6 text-cf-body-lg font-semibold" style={{ color: "var(--cf-text-1)" }}>
          Billing
        </h1>

        <section
          aria-live="polite"
          aria-busy={view.status === "unknown" && view.reason === "loading"}
          className="mt-4 rounded-2xl border border-(--cf-border) bg-(--cf-surface) p-5 sm:p-6"
        >
          {view.status === "unknown" ? (
            <>
              <div className="flex items-center gap-2">
                {view.reason === "error" ? (
                  <TriangleAlert className="h-4 w-4 text-(--cf-warning-text)" aria-hidden="true" />
                ) : null}
                <h2 className="text-cf-body-lg font-semibold" style={{ color: "var(--cf-text-1)" }}>
                  {view.heading}
                </h2>
              </div>
              <p className="mt-2 text-cf-body-sm leading-relaxed">{view.body}</p>
              {view.errorMessage ? (
                <p className="mt-2 text-cf-body-sm text-(--cf-danger-text)">{view.errorMessage}</p>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                className="mt-4"
                onClick={refetch}
              >
                {view.retryLabel}
              </Button>
            </>
          ) : (
            <>
              <p className="text-cf-body-sm font-medium" style={{ color: "var(--cf-text-soft)" }}>
                {view.planLabel} plan
              </p>
              <h2 className="mt-1 text-cf-body-lg font-semibold" style={{ color: "var(--cf-text-1)" }}>
                {view.heading}
              </h2>
              {view.body.map((paragraph) => (
                <p key={paragraph} className="mt-2 text-cf-body-sm leading-relaxed">
                  {paragraph}
                </p>
              ))}
              {view.details.length > 0 ? (
                <dl className="mt-4 divide-y divide-(--cf-border) border-y border-(--cf-border)">
                  {view.details.map((detail) => (
                    <div key={detail.label} className="flex items-baseline justify-between gap-4 py-2.5">
                      <dt className="text-cf-body-sm" style={{ color: "var(--cf-text-soft)" }}>
                        {detail.label}
                      </dt>
                      <dd className="text-cf-body-sm font-medium text-right" style={{ color: "var(--cf-text-1)" }}>
                        {detail.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {view.notices.map((notice) => (
                <p key={notice} className="mt-3 flex items-start gap-2 text-cf-body-sm text-(--cf-warning-text)">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{notice}</span>
                </p>
              ))}
              {view.action?.kind === "portal" ? (
                <Button
                  variant="primary"
                  size="sm"
                  className="mt-5"
                  onClick={openPortal}
                  disabled={portalPending}
                  aria-busy={portalPending}
                >
                  {portalPending ? "Opening…" : view.action.label}
                </Button>
              ) : null}
              {view.action?.kind === "external" ? (
                <a
                  href={view.action.href}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-5 inline-flex h-(--cf-control-height-sm) items-center justify-center rounded-xl border border-(--cf-border) bg-(--cf-surface) px-3 text-cf-body-sm font-semibold text-(--cf-text-1) transition-colors hover:border-(--cf-text-soft)"
                >
                  {view.action.label}
                </a>
              ) : null}
              {portalError ? (
                <p role="alert" className="mt-3 text-cf-body-sm text-(--cf-danger-text)">
                  {portalError}
                </p>
              ) : null}
            </>
          )}
        </section>

        <p className="mt-6 text-cf-body-sm" style={{ color: "var(--cf-text-soft)" }}>
          Questions about billing?{" "}
          <Link href={SUPPORT_PATH} className="underline underline-offset-4">
            Contact support
          </Link>
          .
        </p>
      </div>
    </main>
  );
}
