// Billing management view model (W2-BE-WEB-LEGAL, CL-147; invariants 6-10).
// The page behind /account/billing and /account (→ /book/billing) is reached
// from the iOS app, so it must never sell (OD-11), never invent a plan while
// the entitlement is unknown, and route each proof source to the one place that
// can actually manage it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProSource } from "../../../lib/entitlement-types";
import { APPLE_MANAGE_SUBSCRIPTIONS_URL } from "../../../lib/apple-billing";
import { BookClientError } from "../../../lib/client/book-api";
import {
  BILLING_PORTAL_ROUTE,
  buildBillingView,
  describePortalFailure,
  portalUrlFrom,
  type BillingView,
  type BillingViewInput,
} from "./billing-view-core";

const ALL_SOURCES: (ProSource | undefined)[] = [
  "stripe",
  "apple",
  "license",
  "flow_points",
  "gift_code",
  "admin",
  undefined,
];
const STATUSES = ["active", "past_due", "canceled", "inactive"] as const;
const PRICE_PROBES = ["$7.99/month", "$59.99 CAD", "4.99"];

type Entitlement = NonNullable<BillingViewInput["payload"]>["entitlement"];

/** A payload whose `paywall` throws on access, so reading it fails the test. */
function payloadWith(entitlement: Partial<Entitlement>): NonNullable<BillingViewInput["payload"]> {
  const base: Entitlement = {
    plan: "PRO",
    proStatus: "active",
    freeBookSlots: 2,
    unlockedBookIds: [],
    unlockedBooksCount: 0,
    remainingFreeStarts: 2,
    cancelAtPeriodEnd: false,
    ...entitlement,
  };
  const payload = { entitlement: base } as NonNullable<BillingViewInput["payload"]>;
  Object.defineProperty(payload, "paywall", {
    enumerable: true,
    get() {
      throw new Error("the billing view must never read paywall.* (OD-11)");
    },
  });
  return payload;
}

function loaded(entitlement: Partial<Entitlement>): BillingViewInput {
  return { loading: false, error: null, payload: payloadWith(entitlement) };
}

/** Every state the view can be asked to render. */
function everyState(): { name: string; input: BillingViewInput }[] {
  const states: { name: string; input: BillingViewInput }[] = [
    { name: "loading", input: { loading: true, error: null, payload: null } },
    { name: "refetching", input: { loading: true, error: null, payload: payloadWith({}) } },
    { name: "error", input: { loading: false, error: "Request failed with status 500", payload: null } },
    { name: "no payload", input: { loading: false, error: null, payload: null } },
  ];
  for (const plan of ["FREE", "PRO"] as const) {
    for (const source of ALL_SOURCES) {
      for (const proStatus of STATUSES) {
        for (const dated of [false, true]) {
          states.push({
            name: `${plan}/${source ?? "none"}/${proStatus}/${dated ? "dated" : "undated"}`,
            input: loaded({
              plan,
              proStatus,
              ...(source ? { proSource: source } : {}),
              ...(dated
                ? {
                    currentPeriodEnd: "2026-11-26T00:00:00.000Z",
                    licenseExpiresAt: "2027-01-15T00:00:00.000Z",
                    cancelAtPeriodEnd: true,
                  }
                : {}),
            }),
          });
        }
      }
    }
  }
  return states;
}

function text(view: BillingView): string {
  return JSON.stringify(view);
}

test("billing view offers no purchase affordance in any entitlement state", () => {
  const states = everyState();
  assert.ok(states.length >= 100, `vacuous: only ${states.length} states`);
  for (const { name, input } of states) {
    const view = buildBillingView(input);
    const rendered = text(view);
    assert.doesNotMatch(rendered, /\/pricing|checkout|paywall/i, `${name}: purchase route`);
    assert.doesNotMatch(rendered, /upgrade|subscribe|buy|purchase|start (a |your )?trial|go pro/i, `${name}: purchase copy`);
    assert.doesNotMatch(rendered, /[$€£]\s?\d|\d+\.\d{2}|\b(CAD|USD)\b|\/\s?(month|mo|year|yr)\b|per (month|year)/i, `${name}: price`);
    for (const probe of PRICE_PROBES) assert.ok(!rendered.includes(probe), `${name}: price ${probe}`);
    if (view.status === "known" && view.action) {
      if (view.action.kind === "external") {
        assert.equal(view.action.href, APPLE_MANAGE_SUBSCRIPTIONS_URL, `${name}: only the App Store link is external`);
      } else {
        assert.equal(view.action.kind, "portal");
      }
    }
  }
});

test("the billing client never wires a purchase, checkout or paywall path", () => {
  const client = readFileSync(join(process.cwd(), "app/book/billing/BillingManagementClient.tsx"), "utf8");
  const page = readFileSync(join(process.cwd(), "app/book/billing/page.tsx"), "utf8");
  for (const [label, source] of [["client", client], ["page", page]] as const) {
    assert.doesNotMatch(source, /\/pricing|checkout-session|paywall|pricingTiers|launchBillingAction|"upgrade"/, label);
    assert.doesNotMatch(source, /text-\[\d+px\]/, `${label}: tokenized type classes only`);
  }
  assert.match(client, /buildBillingView\(/, "the client renders the core's decisions");
  assert.match(
    client,
    /fetchBookJson<[^>]*>\(\s*BILLING_PORTAL_ROUTE,\s*\{\s*method:\s*"POST"/,
    "the client POSTs to the portal route constant",
  );
  assert.match(client, /handleReauthRequired\(/, "the client uses the existing re-auth flow");
});

test("unknown or failed entitlements render as unknown with retry, never Free", () => {
  const unknownInputs: { name: string; input: BillingViewInput }[] = [
    { name: "loading", input: { loading: true, error: null, payload: null } },
    { name: "refetching over a stale payload", input: { loading: true, error: null, payload: payloadWith({ plan: "FREE" }) } },
    { name: "error", input: { loading: false, error: "Unable to load plan details.", payload: null } },
    { name: "error with a stale payload", input: { loading: false, error: "boom", payload: payloadWith({ plan: "FREE" }) } },
    { name: "no payload and no error", input: { loading: false, error: null, payload: null } },
    { name: "unrecognised plan", input: loaded({ plan: "TRIAL" as unknown as Entitlement["plan"] }) },
    { name: "missing entitlement", input: { loading: false, error: null, payload: {} as NonNullable<BillingViewInput["payload"]> } },
  ];
  for (const { name, input } of unknownInputs) {
    const view = buildBillingView(input);
    assert.equal(view.status, "unknown", `${name} must be unknown`);
    if (view.status !== "unknown") continue;
    assert.ok(view.retryLabel.length > 0, `${name} must offer a retry`);
    assert.doesNotMatch(text(view), /\bfree\b|\bpro\b|plan is|stripe|app store/i, `${name} must not name any plan or source`);
  }
  const loadingView = buildBillingView({ loading: true, error: null, payload: null });
  assert.equal(loadingView.status === "unknown" && loadingView.reason, "loading");
  const errorView = buildBillingView({ loading: false, error: "Unable to load plan details.", payload: null });
  assert.equal(errorView.status === "unknown" && errorView.reason, "error");
  assert.equal(errorView.status === "unknown" && errorView.errorMessage, "Unable to load plan details.");
});

test("stripe gets the portal action, apple gets the App Store link, other sources get copy only", () => {
  const stripe = buildBillingView(loaded({ proSource: "stripe" }));
  assert.equal(stripe.status, "known");
  assert.deepEqual(stripe.status === "known" && stripe.action, { kind: "portal", label: "Manage billing" });

  const apple = buildBillingView(loaded({ proSource: "apple" }));
  assert.ok(apple.status === "known");
  assert.deepEqual(apple.action, {
    kind: "external",
    label: "Manage in the App Store",
    href: APPLE_MANAGE_SUBSCRIPTIONS_URL,
  });
  assert.match(apple.heading, /Managed via the App Store/);

  const expectedHeading: Record<"license" | "flow_points" | "gift_code" | "admin", RegExp> = {
    license: /license key/i,
    flow_points: /Insight Points/i,
    gift_code: /gift/i,
    admin: /granted by ChapterFlow/i,
  };
  const seenHeadings = new Set<string>();
  for (const source of ["license", "flow_points", "gift_code", "admin"] as const) {
    const view = buildBillingView(loaded({ proSource: source }));
    assert.ok(view.status === "known", source);
    assert.equal(view.action, null, `${source} gets no portal and no purchase action`);
    assert.match(view.heading, expectedHeading[source], `${source} gets source-specific copy`);
    seenHeadings.add(view.heading);
  }
  assert.equal(seenHeadings.size, 4, "each promotional source has its own copy");

  // A Stripe-sourced FREE account (lapsed) is not offered the portal.
  const lapsed = buildBillingView(loaded({ plan: "FREE", proSource: "stripe", proStatus: "canceled" }));
  assert.ok(lapsed.status === "known");
  assert.equal(lapsed.action, null);
  assert.equal(lapsed.planLabel, "Free");

  // PRO with no source: confirmed Pro, unknown billing — no action, no guess.
  const unsourced = buildBillingView(loaded({}));
  assert.ok(unsourced.status === "known");
  assert.equal(unsourced.action, null);
  assert.doesNotMatch(text(unsourced), /stripe|app store|license|gift|insight points/i);
});

test("an expiry or period date appears only when the server sent one", () => {
  const dateLike = /2026|2027|ends|expires/i;
  for (const source of ALL_SOURCES) {
    const undated = buildBillingView(loaded({ ...(source ? { proSource: source } : {}) }));
    assert.ok(undated.status === "known");
    assert.equal(undated.details.some((d) => dateLike.test(`${d.label} ${d.value}`)), false, `${source}: no date was sent`);
  }
  const license = buildBillingView(loaded({ proSource: "license", licenseExpiresAt: "2027-01-15T00:00:00.000Z" }));
  assert.ok(license.status === "known");
  assert.ok(license.details.some((d) => /expires/i.test(d.label) && /2027/.test(d.value)), "license expiry");
  // The license source reads licenseExpiresAt, never currentPeriodEnd.
  const licenseWrongField = buildBillingView(loaded({ proSource: "license", currentPeriodEnd: "2026-11-26T00:00:00.000Z" }));
  assert.ok(licenseWrongField.status === "known");
  assert.equal(licenseWrongField.details.some((d) => /2026/.test(d.value)), false);

  for (const source of ["stripe", "apple", "flow_points", "gift_code", "admin"] as const) {
    const view = buildBillingView(loaded({ proSource: source, currentPeriodEnd: "2026-11-26T00:00:00.000Z" }));
    assert.ok(view.status === "known");
    assert.ok(view.details.some((d) => /2026/.test(d.value)), `${source} shows the server's date`);
  }
  const garbage = buildBillingView(loaded({ proSource: "gift_code", currentPeriodEnd: "not-a-date" }));
  assert.ok(garbage.status === "known");
  assert.equal(garbage.details.some((d) => /ends|expires/i.test(d.label)), false, "an unparseable date is not shown");

  // Stripe never claims auto-renewal; a scheduled cancellation is stated when the server says so.
  const ending = buildBillingView(loaded({ proSource: "stripe", currentPeriodEnd: "2026-11-26T00:00:00.000Z", cancelAtPeriodEnd: true }));
  assert.ok(ending.status === "known");
  assert.doesNotMatch(text(ending), /renew/i);
  assert.ok(ending.notices.some((n) => /cancel/i.test(n)));
});

test("payment problems are surfaced from the server's status", () => {
  const stripe = buildBillingView(loaded({ proSource: "stripe", proStatus: "past_due" }));
  assert.ok(stripe.status === "known");
  assert.ok(stripe.notices.some((n) => /payment/i.test(n)));
  assert.ok(stripe.action?.kind === "portal");
  const apple = buildBillingView(loaded({ proSource: "apple", proStatus: "past_due" }));
  assert.ok(apple.status === "known");
  assert.ok(apple.notices.some((n) => /Apple/i.test(n)));
});

test("portal failures: reauth uses the re-auth flow, other codes show the route's message", () => {
  assert.deepEqual(
    describePortalFailure(new BookClientError("Please sign in again.", 401, "reauth_required")),
    { kind: "reauth" },
  );
  assert.deepEqual(
    describePortalFailure(new BookClientError("x", 401, undefined, { reauth: true })),
    { kind: "reauth" },
  );
  const routeMessage = "Your Pro access is managed through the App Store — manage or cancel it from Settings on your iPhone, not here.";
  assert.deepEqual(
    describePortalFailure(new BookClientError(routeMessage, 400, "not_stripe_subscriber")),
    { kind: "error", message: routeMessage },
  );
  assert.deepEqual(
    describePortalFailure(new BookClientError("No billing customer is attached to this account.", 400, "customer_not_found")),
    { kind: "error", message: "No billing customer is attached to this account." },
  );
  const generic = describePortalFailure(new TypeError("Failed to fetch"));
  assert.equal(generic.kind, "error");
  assert.ok(generic.kind === "error" && generic.message.length > 0);
});

test("the portal URL is used only when the route returned an https URL", () => {
  assert.equal(BILLING_PORTAL_ROUTE, "/app/api/book/billing/portal-session");
  assert.equal(portalUrlFrom({ portalUrl: "https://billing.stripe.com/p/session/abc" }), "https://billing.stripe.com/p/session/abc");
  assert.equal(portalUrlFrom({ portalUrl: "javascript:alert(1)" }), null);
  assert.equal(portalUrlFrom({ portalUrl: "http://billing.stripe.com/x" }), null);
  assert.equal(portalUrlFrom({}), null);
  assert.equal(portalUrlFrom(null), null);
});
