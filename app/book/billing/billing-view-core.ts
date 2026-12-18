// Pure decisions for the signed-in billing-management view (/book/billing,
// reached from /account/billing and /account; W2-BE-WEB-LEGAL, CL-147).
//
// The iOS app opens this page, so it must:
//   - never sell: no upgrade, checkout, pricing link or price, and it never
//     reads `paywall.*` from the entitlements response (OD-11);
//   - never invent a plan: while loading or after a failure the plan is
//     UNKNOWN, with a retry, never "Free" (unknown ≠ empty);
//   - send each proof source to the one place that can manage it: Stripe →
//     our portal route, Apple → Apple's subscription settings, everything else
//     → copy only, with a date only when the server sent one.
//
// Kept free of React and `server-only` so it is unit-testable under tsx.

import { APPLE_MANAGE_SUBSCRIPTIONS_URL } from "@/lib/apple-billing";
import { BookClientError, isReauthRequired } from "@/lib/client/book-api";
import type { BillingState } from "@/app/book/hooks/useBookEntitlements";

export const BILLING_PORTAL_ROUTE = "/app/api/book/billing/portal-session";
export const BILLING_VIEW_PATH = "/book/billing";
export const SUPPORT_PATH = "/contact";

export type BillingViewInput = Pick<BillingState, "loading" | "payload" | "error">;

type Entitlement = NonNullable<BillingState["payload"]>["entitlement"];

export type BillingAction =
  | { kind: "portal"; label: "Manage billing" }
  | { kind: "external"; label: "Manage in the App Store"; href: typeof APPLE_MANAGE_SUBSCRIPTIONS_URL };

export type BillingDetail = { label: string; value: string };

export type BillingView =
  | {
      status: "unknown";
      reason: "loading" | "error";
      heading: string;
      body: string;
      /** The load error to show (the hook's message), or null while loading. */
      errorMessage: string | null;
      retryLabel: string;
    }
  | {
      status: "known";
      planLabel: "Free" | "Pro";
      heading: string;
      body: string[];
      details: BillingDetail[];
      /** Warnings the server's status implies (payment problem, scheduled cancellation). */
      notices: string[];
      action: BillingAction | null;
    };

const UNKNOWN_HEADING = "Billing details unavailable";

function unknownView(reason: "loading" | "error", errorMessage: string | null): BillingView {
  return reason === "loading"
    ? {
        status: "unknown",
        reason,
        heading: "Checking your billing details…",
        body: "We're confirming your account with the server. Nothing is shown until it answers.",
        errorMessage: null,
        retryLabel: "Retry",
      }
    : {
        status: "unknown",
        reason,
        heading: UNKNOWN_HEADING,
        body: "We couldn't load your account details, so we're not showing any. Try again in a moment.",
        errorMessage,
        retryLabel: "Try again",
      };
}

/** Format a server ISO timestamp as a calendar date, or null when absent or unparseable. */
export function formatServerDate(iso: string | undefined | null): string | null {
  if (typeof iso !== "string" || iso.length === 0) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

const STATUS_LABEL: Record<Entitlement["proStatus"], string> = {
  active: "Active",
  past_due: "Payment problem",
  canceled: "Canceled",
  inactive: "Inactive",
};

function statusDetail(entitlement: Entitlement): BillingDetail[] {
  const label = STATUS_LABEL[entitlement.proStatus];
  return label ? [{ label: "Status", value: label }] : [];
}

function dateDetail(label: string, iso: string | undefined): BillingDetail[] {
  const value = formatServerDate(iso);
  return value ? [{ label, value }] : [];
}

function proView(entitlement: Entitlement): BillingView {
  const base = { status: "known" as const, planLabel: "Pro" as const };
  const status = statusDetail(entitlement);
  switch (entitlement.proSource) {
    case "stripe": {
      const notices: string[] = [];
      if (entitlement.proStatus === "past_due") {
        notices.push("Your last payment didn't go through. Update your payment method in Manage billing to keep Pro.");
      }
      if (entitlement.cancelAtPeriodEnd === true) {
        notices.push("Your subscription is set to cancel at the end of the current billing period.");
      }
      return {
        ...base,
        heading: "Billed on the web through Stripe",
        body: [
          "Update your payment method, see your invoices, or cancel in the secure Stripe billing portal.",
        ],
        details: [
          { label: "Billed through", value: "Stripe (web)" },
          ...status,
          ...dateDetail(
            entitlement.cancelAtPeriodEnd === true ? "Access ends" : "Current period ends",
            entitlement.currentPeriodEnd,
          ),
        ],
        notices,
        action: { kind: "portal", label: "Manage billing" },
      };
    }
    case "apple":
      return {
        ...base,
        heading: "Managed via the App Store",
        body: [
          "This subscription is billed to your Apple ID. Change or cancel it in your Apple ID subscription settings; it can't be managed here.",
        ],
        details: [
          { label: "Billed through", value: "Apple App Store" },
          ...status,
          ...dateDetail("Current period ends", entitlement.currentPeriodEnd),
        ],
        notices:
          entitlement.proStatus === "past_due"
            ? ["Apple reported a billing problem with this subscription. Update your payment method in your Apple ID settings."]
            : [],
        action: {
          kind: "external",
          label: "Manage in the App Store",
          href: APPLE_MANAGE_SUBSCRIPTIONS_URL,
        },
      };
    case "license":
      return {
        ...base,
        heading: "Pro from a license key",
        body: [
          "Your Pro access comes from a license key, so there's no subscription to manage or cancel. Questions about your license? Contact support.",
        ],
        details: [
          { label: "Source", value: "License key" },
          ...status,
          ...dateDetail("License expires", entitlement.licenseExpiresAt),
        ],
        notices: [],
        action: null,
      };
    case "flow_points":
      return {
        ...base,
        heading: "Pro from Insight Points",
        body: ["This is a timed reward pass, not a subscription, so there's nothing to manage or cancel."],
        details: [
          { label: "Source", value: "Insight Points reward" },
          ...status,
          ...dateDetail("Pro access ends", entitlement.currentPeriodEnd),
        ],
        notices: [],
        action: null,
      };
    case "gift_code":
      return {
        ...base,
        heading: "Pro from a gift",
        body: ["Someone gave you Pro. It's not a subscription, so there's nothing to manage or cancel."],
        details: [
          { label: "Source", value: "Gift" },
          ...status,
          ...dateDetail("Pro access ends", entitlement.currentPeriodEnd),
        ],
        notices: [],
        action: null,
      };
    case "admin":
      return {
        ...base,
        heading: "Pro granted by ChapterFlow",
        body: ["The ChapterFlow team granted your Pro access. There's no subscription to manage or cancel."],
        details: [
          { label: "Source", value: "Granted by ChapterFlow" },
          ...status,
          ...dateDetail("Pro access ends", entitlement.currentPeriodEnd),
        ],
        notices: [],
        action: null,
      };
    default:
      // Confirmed Pro, but the server did not say how it is billed: say so and
      // offer support, never guess a billing channel.
      return {
        ...base,
        heading: "Your Pro access is active",
        body: [
          "We couldn't tell how this plan is billed, so there's nothing to manage here. Contact support if you need to change it.",
        ],
        details: [...status],
        notices: [],
        action: null,
      };
  }
}

/** Every decision the billing page renders, from the entitlements hook state alone. */
export function buildBillingView(input: BillingViewInput): BillingView {
  if (input.loading) return unknownView("loading", null);
  if (input.error) return unknownView("error", input.error);
  // Read `entitlement` only; `paywall` (price, tiers) is never touched.
  const entitlement = input.payload?.entitlement;
  if (!entitlement || typeof entitlement !== "object") return unknownView("error", null);
  if (entitlement.plan === "PRO") return proView(entitlement);
  if (entitlement.plan === "FREE") {
    return {
      status: "known",
      planLabel: "Free",
      heading: "No active subscription",
      body: ["Your account is on the Free plan, so there's no billing to manage."],
      details: [],
      notices: [],
      action: null,
    };
  }
  return unknownView("error", null);
}

export type PortalFailure = { kind: "reauth" } | { kind: "error"; message: string };

/**
 * Map a failed `POST /app/api/book/billing/portal-session` to what the view
 * does: a 401 `reauth_required` goes through the existing forced re-login; any
 * other route error shows the route's own message.
 */
export function describePortalFailure(error: unknown): PortalFailure {
  if (isReauthRequired(error)) return { kind: "reauth" };
  if (error instanceof BookClientError && error.message.trim().length > 0) {
    return { kind: "error", message: error.message };
  }
  return { kind: "error", message: "We couldn't open the billing portal. Check your connection and try again." };
}

/** The portal URL from the route's 200 body, only when it is an https URL. */
export function portalUrlFrom(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || !("portalUrl" in payload)) return null;
  const value = (payload as { portalUrl?: unknown }).portalUrl;
  if (typeof value !== "string") return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
