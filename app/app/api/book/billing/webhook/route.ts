import "server-only";
import { withBookApiErrors, bookOk, bookErr } from "@/app/app/api/book/_lib/http";
import { getBookTableName, getBookAnalyticsTableName } from "@/app/app/api/book/_lib/env";
import {
  getAccountStatus,
  getUserIdByStripeCustomer,
  claimStripeWebhookEvent,
  completeStripeWebhookEvent,
  releaseStripeWebhookClaim,
  mapStripeCustomerToUser,
  recordBillingEvent,
  updateUserEntitlementFromStripe,
  setEntitlementDisputeMarker,
} from "@/app/app/api/book/_lib/repo";
import { analyticsTrackSubscription } from "@/app/app/api/book/_lib/analytics-repo";
import {
  getStripeClient,
  getStripeWebhookSecretOrThrow,
} from "@/app/app/api/book/_lib/stripe-service";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { isStripeSignatureVerificationError } from "@/app/app/api/book/_lib/webhook-signature-core";
import { mapSubscriptionStatus } from "@/app/app/api/book/_lib/subscription-status";
import { isDeletedAccountEvent } from "@/app/app/api/book/_lib/stripe-deleted-account";
import { classifyDisputeResolution } from "@/app/app/api/book/_lib/dispute-event-core";
import { buildRefundRecords, type RefundCharge } from "@/app/app/api/book/_lib/refund-events";
import { extractBillingDetails } from "@/app/app/api/book/_lib/billing-details";
import { BILLING_CURRENCY } from "@/lib/pricing";
import { putOpsMetric } from "@/app/app/api/book/_lib/cloudwatch-metrics";
import { sendTrialEndingEmail } from "@/app/app/api/book/_lib/trial-ending-email";
import { logger } from "@/lib/logging/logger";

export const runtime = "nodejs";

function isoFromUnix(value: number | null | undefined): string | undefined {
  if (!value || !Number.isFinite(value)) return undefined;
  return new Date(value * 1000).toISOString();
}

async function resolveUserIdForEvent(
  tableName: string,
  customerId: string | null,
  metadataUserId: string | undefined
): Promise<string | null> {
  if (metadataUserId) return metadataUserId;
  if (!customerId) return null;
  return getUserIdByStripeCustomer(tableName, customerId);
}

/**
 * Events that change an account's billing state. Refunds and disputes are not
 * among them: those are finance records first and are kept for every customer.
 */
function isAccountBillingEvent(type: string): boolean {
  return /^(checkout\.session|customer\.subscription|invoice)\.|^customer\.deleted$/.test(type);
}

// §6.1 amended — The referral_pro_inviter 600 IP payout has been REMOVED
// entirely (uncapped per-occurrence faucet, sender-benefit framing). Referral
// rewards are now milestone-gated via escalation tiers (§6.3, P3), so the
// webhook no longer fires any referral payout on Pro conversion.

export async function POST(req: Request) {
  // skipOriginCheck (#6): Stripe's server-to-server webhook carries no browser
  // Origin/Sec-Fetch headers, so the same-origin CSRF guard would otherwise
  // strict-reject it (no Origin on an unsafe method). Authenticity here is
  // enforced by the Stripe signature verification below, not by origin.
  return withBookApiErrors(req, async () => {
    const tableName = await getBookTableName();
    const stripe = await getStripeClient();
    const webhookSecret = await getStripeWebhookSecretOrThrow();

    const signature = req.headers.get("stripe-signature");
    if (!signature) {
      throw new BookApiError(400, "missing_signature", "Missing Stripe signature.");
    }

    const payload = await req.text();
    let event;
    try {
      event = stripe.webhooks.constructEvent(payload, signature, webhookSecret);
    } catch (err) {
      // Only return 400 for signature verification failures (a CLIENT error:
      // Stripe must NOT retry and the processing-failure ops alarm must NOT
      // fire). Detect by the StripeSignatureVerificationError TYPE, not the
      // message text — the SDK throws this error with five distinct messages,
      // two of which ("Timestamp outside the tolerance zone" from a
      // replayed/clock-skewed delivery, and "No webhook payload was provided.")
      // contain no "signature" substring and previously leaked out as a 500,
      // triggering up to 3 days of Stripe retries + false ops alarms.
      // Genuine server errors still bubble as 500 so Stripe legitimately retries.
      if (isStripeSignatureVerificationError(err)) {
        throw new BookApiError(400, "invalid_signature", "Invalid Stripe webhook signature.");
      }
      throw err;
    }

    // Wrap all post-verification processing so any failure (which makes Stripe
    // retry the delivery) is surfaced as a custom CloudWatch metric the frontend
    // stack alarms on. Signature/format failures above are client errors, not
    // processing failures, so they're deliberately outside this block.
    try {
    // CLAIM-BEFORE-PROCESS (#10): atomically take an exclusive PROCESSING lease
    // on this event id BEFORE running any side effects. Under parallel Stripe
    // redelivery exactly one invocation wins the conditional Put; every other
    // sees "duplicate" and short-circuits, so the side effects run at most once.
    // A prior attempt that crashed mid-processing leaves a PROCESSING marker
    // with a finite TTL; once its lease expires a Stripe retry reclaims and
    // reprocesses — a crash can never permanently mark an event processed.
    const [claim, analyticsTable] = await Promise.all([
      claimStripeWebhookEvent(tableName, event.id, event.type),
      getBookAnalyticsTableName(),
    ]);
    if (claim === "done") {
      // Already fully processed under the claim-lease (or the legacy record-last
      // scheme) — safe to acknowledge.
      return bookOk({ received: true, duplicate: true });
    }
    if (claim === "in_progress") {
      // Another delivery holds a live PROCESSING lease (or a crashed worker's
      // lease has not yet expired). Return NON-2xx so Stripe RETRIES instead of
      // marking the event delivered — acknowledging here would permanently drop
      // an event whose first delivery failed mid-processing.
      return bookErr(req, 409, "webhook_in_progress", "Event is already being processed; please retry.");
    }

    const deletedAccountPort = {
      accountStatus: (userId: string) => getAccountStatus(tableName, userId),
      customerDeleted: async (id: string) =>
        (await stripe.customers.retrieve(id)).deleted === true,
    };
    if (isAccountBillingEvent(event.type)) {
      const object = event.data.object as {
        id: string;
        customer?: string | null;
        metadata?: { userId?: string } | null;
      };
      const customerId = event.type === "customer.deleted" ? object.id : (object.customer ?? null);
      const mappedUserId = customerId
        ? await getUserIdByStripeCustomer(tableName, customerId)
        : null;
      if (
        await isDeletedAccountEvent(deletedAccountPort, {
          userId: object.metadata?.userId ?? mappedUserId,
          customerId,
          customerMapped: mappedUserId !== null,
        })
      ) {
        // The account's data is erased: nothing to update, and nothing to retry.
        logger.info("stripe_webhook_deleted_account", { eventType: event.type });
        await completeStripeWebhookEvent(tableName, event.id);
        return bookOk({ received: true });
      }
    }

    // checkout.session.completed fires for synchronous payment methods (cards).
    // checkout.session.async_payment_succeeded fires for delayed methods like
    // SEPA Debit, Bacs, OXXO once funds clear (sometimes days later). The
    // session payload shape is identical, so we share the handler.
    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded"
    ) {
      const session = event.data.object as { customer: string | null; subscription?: string | null; metadata?: { userId?: string } };
      const customerId = session.customer;
      const userId = await resolveUserIdForEvent(
        tableName,
        customerId,
        session.metadata?.userId
      );
      if (!userId || !customerId) {
        // Throw 500 so Stripe retries — silent success would permanently lose
        // the upgrade if e.g. the customer→user mapping hasn't propagated yet.
        throw new BookApiError(
          500,
          "user_resolution_failed",
          `checkout.session.completed: could not resolve user (customer=${customerId ?? "null"})`
        );
      }
      {
        await mapStripeCustomerToUser(tableName, customerId, userId);
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: "PRO",
          proStatus: "active",
          proSource: "stripe",
          stripeCustomerId: customerId,
          stripeSubscriptionId: session.subscription ?? undefined,
          stripeEventCreatedAt: event.created,
        });
        if (analyticsTable) {
          analyticsTrackSubscription(analyticsTable, {
            userId,
            plan: "PRO",
            proStatus: "active",
            proSource: "stripe",
            stripeCustomerId: customerId,
            stripeSubscriptionId: session.subscription ?? undefined,
          }).catch(() => {});
        }
      }
    } else if (event.type === "checkout.session.async_payment_failed") {
      // Delayed payment method failed before funds cleared. The user never
      // became Pro, so there's no entitlement to revert — just audit log.
      const session = event.data.object as { customer: string | null };
      if (session.customer && analyticsTable) {
        const userId = await getUserIdByStripeCustomer(tableName, session.customer);
        if (userId) {
          analyticsTrackSubscription(analyticsTable, {
            userId,
            plan: "FREE",
            proStatus: "inactive",
            stripeCustomerId: session.customer,
          }).catch(() => {});
        }
      }
    } else if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted" ||
      event.type === "customer.subscription.paused" ||
      event.type === "customer.subscription.resumed"
    ) {
      const subscription = event.data.object as {
        customer: string;
        id: string;
        status: string;
        current_period_end?: number;
        cancel_at_period_end?: boolean;
        currency?: string;
        items?: {
          data?: Array<{
            price?: {
              id?: string;
              unit_amount?: number;
              currency?: string;
              recurring?: { interval?: string };
            };
          }>;
        };
        discount?: { coupon?: { id?: string } };
        metadata?: { userId?: string };
      };
      const userId = await resolveUserIdForEvent(
        tableName,
        subscription.customer,
        subscription.metadata?.userId
      );
      if (!userId) {
        throw new BookApiError(
          500,
          "user_resolution_failed",
          `${event.type}: could not resolve user for customer ${subscription.customer}`
        );
      }
      {
        const mapped = mapSubscriptionStatus(subscription.status);
        const firstItem = subscription.items?.data?.[0]?.price;
        const subCurrency =
          subscription.currency?.toUpperCase() ?? firstItem?.currency?.toUpperCase();
        if (subCurrency && subCurrency !== BILLING_CURRENCY) {
          // We sell in a single currency (BILLING_CURRENCY). A different currency
          // means a misconfigured Stripe Price or an unplanned market — admin MRR
          // assumes one currency, so flag it. Do NOT reject: dropping the event
          // would desync the entitlement from Stripe.
          logger.warn("stripe_webhook_subscription_unexpected_currency", {
            subscriptionId: subscription.id,
            billedCurrency: subCurrency,
            expectedCurrency: BILLING_CURRENCY,
          });
        }
        const subAmountCents = firstItem?.unit_amount;
        const subPriceId = firstItem?.id;
        const subInterval = firstItem?.recurring?.interval;

        await mapStripeCustomerToUser(tableName, subscription.customer, userId);
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: mapped.plan,
          proStatus: mapped.proStatus,
          proSource: mapped.plan === "PRO" ? "stripe" : undefined,
          stripeCustomerId: subscription.customer,
          stripeSubscriptionId: subscription.id,
          currentPeriodEnd: isoFromUnix(subscription.current_period_end),
          cancelAtPeriodEnd: subscription.cancel_at_period_end ?? false,
          billingCurrency: subCurrency,
          subscriptionAmountCents: subAmountCents,
          stripePriceId: subPriceId,
          subscriptionInterval: subInterval,
          stripeEventCreatedAt: event.created,
        });
        if (analyticsTable) {
          analyticsTrackSubscription(analyticsTable, {
            userId,
            plan: mapped.plan,
            proStatus: mapped.proStatus,
            proSource: mapped.plan === "PRO" ? "stripe" : undefined,
            stripeCustomerId: subscription.customer,
            stripeSubscriptionId: subscription.id,
            currentPeriodEnd: isoFromUnix(subscription.current_period_end),
          }).catch(() => {});
        }
      }
    } else if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object as {
        customer: string | null;
        subscription?: string | null;
        // last_finalization_error only carries invoice-FINALIZATION failures, a
        // rare category. The real card-decline reason (card_declined,
        // insufficient_funds, expired_card) lives on the associated
        // PaymentIntent's last_payment_error.code, resolved below.
        last_finalization_error?: { code?: string; message?: string };
        payment_intent?: string | { id?: string; last_payment_error?: { code?: string } } | null;
      };
      if (invoice.customer) {
        const userId = await getUserIdByStripeCustomer(tableName, invoice.customer);
        if (!userId) {
          throw new BookApiError(
            500,
            "user_resolution_failed",
            `invoice.payment_failed: no user for customer ${invoice.customer}`
          );
        }
        // Resolve the decline reason from the PaymentIntent's last_payment_error
        // so admin dunning can distinguish a declined card from insufficient
        // funds. Best-effort: a retrieve failure must NOT block the past_due
        // entitlement write (mirrors invoice.paid's charge retrieve above).
        let declineCode: string | undefined;
        try {
          const pi = invoice.payment_intent;
          if (pi && typeof pi === "object" && pi.last_payment_error?.code) {
            // Already expanded on the event payload.
            declineCode = pi.last_payment_error.code;
          } else {
            const piId = typeof pi === "string" ? pi : pi?.id;
            if (piId) {
              const paymentIntent = await stripe.paymentIntents.retrieve(piId);
              declineCode = paymentIntent.last_payment_error?.code;
            }
          }
        } catch {
          declineCode = undefined;
        }
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: "PRO",
          proStatus: "past_due",
          proSource: "stripe",
          stripeCustomerId: invoice.customer,
          stripeSubscriptionId: invoice.subscription ?? undefined,
          failedPaymentLastReason:
            declineCode ?? invoice.last_finalization_error?.code ?? "payment_failed",
          stripeEventCreatedAt: event.created,
        });
        if (analyticsTable) {
          analyticsTrackSubscription(analyticsTable, {
            userId,
            plan: "PRO",
            proStatus: "past_due",
            proSource: "stripe",
            stripeCustomerId: invoice.customer,
            stripeSubscriptionId: invoice.subscription ?? undefined,
          }).catch(() => {});
        }
      }
    } else if (event.type === "invoice.paid") {
      const invoice = event.data.object as {
        customer: string | null;
        subscription?: string | null;
        charge?: string | null;
        amount_paid?: number;
        currency?: string;
        status_transitions?: { paid_at?: number };
      };
      if (invoice.customer) {
        const userId = await getUserIdByStripeCustomer(tableName, invoice.customer);
        if (!userId) {
          throw new BookApiError(
            500,
            "user_resolution_failed",
            `invoice.paid: no user for customer ${invoice.customer}`
          );
        }
        // Capture card brand/country + billing country for the admin billing
        // panels. Best-effort: a retrieve failure must NOT fail an already-
        // succeeded payment (the entitlement update below is the critical part).
        let billingDetails = {} as ReturnType<typeof extractBillingDetails>;
        if (invoice.charge) {
          try {
            const charge = await stripe.charges.retrieve(invoice.charge);
            billingDetails = extractBillingDetails(charge);
          } catch {
            billingDetails = {};
          }
        }
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: "PRO",
          proStatus: "active",
          proSource: "stripe",
          stripeCustomerId: invoice.customer,
          stripeSubscriptionId: invoice.subscription ?? undefined,
          lastInvoiceAmountCents: invoice.amount_paid,
          lastInvoiceCurrency: invoice.currency?.toUpperCase(),
          lastInvoicePaidAt: isoFromUnix(invoice.status_transitions?.paid_at),
          billingCountry: billingDetails.billingCountry,
          cardBrand: billingDetails.cardBrand,
          cardCountry: billingDetails.cardCountry,
          stripeEventCreatedAt: event.created,
        });
        if (analyticsTable) {
          analyticsTrackSubscription(analyticsTable, {
            userId,
            plan: "PRO",
            proStatus: "active",
            proSource: "stripe",
            stripeCustomerId: invoice.customer,
            stripeSubscriptionId: invoice.subscription ?? undefined,
          }).catch(() => {});
        }
      }
    } else if (event.type === "invoice.payment_action_required") {
      // 3D Secure / SCA challenge needed. Mark as past_due so the UI can
      // prompt the user to update their payment method via the portal.
      const invoice = event.data.object as {
        customer: string | null;
        subscription?: string | null;
      };
      if (invoice.customer) {
        const userId = await getUserIdByStripeCustomer(tableName, invoice.customer);
        if (!userId) {
          throw new BookApiError(
            500,
            "user_resolution_failed",
            `invoice.payment_action_required: no user for customer ${invoice.customer}`
          );
        }
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: "PRO",
          proStatus: "past_due",
          proSource: "stripe",
          stripeCustomerId: invoice.customer,
          stripeSubscriptionId: invoice.subscription ?? undefined,
          stripeEventCreatedAt: event.created,
        });
      }
    } else if (event.type === "customer.subscription.trial_will_end") {
      // Trial ending in ~3 days. Send the transactional pre-charge reminder
      // (card-network requirement for free-trial → paid), and record analytics.
      const subscription = event.data.object as {
        customer: string;
        trial_end?: number | null;
        items?: {
          data?: Array<{
            price?: {
              unit_amount?: number | null;
              currency?: string | null;
              recurring?: { interval?: string | null } | null;
            } | null;
          }>;
        };
      };
      if (subscription.customer) {
        if (analyticsTable) {
          const userId = await getUserIdByStripeCustomer(tableName, subscription.customer);
          if (userId) {
            analyticsTrackSubscription(analyticsTable, {
              userId,
              plan: "PRO",
              proStatus: "active",
              proSource: "stripe",
              stripeCustomerId: subscription.customer,
            }).catch(() => {});
          }
        }
        const trialEmail = await sendTrialEndingEmail(stripe, tableName, subscription);
        // A transient send failure (reason-less sent:false — sendTrialEndingEmail
        // already RELEASED its dedup marker) MUST make Stripe retry, or the
        // card-network-required pre-charge notice is lost forever (Stripe stops
        // retrying after the first 2xx). Throw so the event is NOT completed DONE
        // and a redelivery re-attempts the send. Terminal outcomes (suppressed /
        // no_email / already_sent / no_trial / no_customer / no_sender) carry a
        // `reason` and complete normally — retrying them is futile. A thrown
        // Stripe/SES transport error likewise propagates to the outer catch
        // (release claim → non-2xx), which is the desired retry.
        if (!trialEmail.sent && !trialEmail.reason) {
          throw new BookApiError(
            500,
            "trial_email_retry",
            "Trial-ending email send failed transiently; retrying.",
          );
        }
      }
    } else if (event.type === "charge.refunded") {
      // Persist a durable refund record for the admin finance report. We do NOT
      // downgrade here: refunds may be partial, and a refund that cancels the
      // subscription fires a separate customer.subscription.deleted that handles
      // the entitlement. (Previously this wrongly stamped the analytics snapshot
      // "canceled", corrupting analytics for partial refunds.)
      const charge = event.data.object as RefundCharge;
      const userId = charge.customer
        ? await getUserIdByStripeCustomer(tableName, charge.customer)
        : null;
      // buildRefundRecords (pure, unit-tested) handles the per-refund vs
      // cumulative-fallback and idempotency-key logic; we add userId + ISO here.
      for (const rec of buildRefundRecords(charge, event.id, BILLING_CURRENCY)) {
        await recordBillingEvent(tableName, {
          kind: "refund",
          eventId: rec.eventId,
          userId,
          stripeCustomerId: rec.stripeCustomerId,
          chargeId: rec.chargeId,
          amountCents: rec.amountCents,
          currency: rec.currency,
          reason: rec.reason,
          status: rec.status,
          createdAt: isoFromUnix(rec.createdUnix) ?? new Date().toISOString(),
        });
      }
    } else if (event.type === "charge.dispute.created") {
      // A chargeback. Policy: record it AND revoke access immediately — the
      // customer reversed payment, so Pro ends now. The proSource guard inside
      // updateUserEntitlementFromStripe protects license/gift/flow_points users;
      // only a stripe-source entitlement is downgraded. The sticky disputeOpen
      // marker, however, is recorded for ALL account types via the dedicated
      // un-gated setEntitlementDisputeMarker below — otherwise a chargeback on a
      // non-stripe-PRO account would leave no marker and a later stale Stripe
      // activation could re-grant Pro. The Dispute object carries the charge id
      // but not the customer, so retrieve the charge to resolve customer → user.
      const dispute = event.data.object as {
        id: string;
        charge?: string | null;
        amount?: number;
        currency?: string;
        reason?: string | null;
        status?: string | null;
        created?: number;
      };
      // Resolve the customer via the charge. We intentionally do NOT swallow a
      // retrieve failure: letting it throw makes the handler 500 so Stripe
      // retries. Because the event is NOT completed (the PROCESSING lease just
      // expires and a retry reclaims it) — a transient Stripe blip must not
      // silently skip revoking access. A charge that genuinely has
      // no customer just yields null → record-only, no downgrade.
      let customerId: string | null = null;
      let chargeCreatedUnix: number | undefined;
      if (typeof dispute.charge === "string") {
        const charge = await stripe.charges.retrieve(dispute.charge);
        customerId = typeof charge.customer === "string" ? charge.customer : null;
        chargeCreatedUnix = charge.created;
      }
      const userId = customerId
        ? await getUserIdByStripeCustomer(tableName, customerId)
        : null;
      // Record the durable finance row FIRST. It is idempotent on a deterministic
      // SK (recordBillingEvent's attribute_not_exists(SK) guard), so writing it
      // before a possible retry-throw below cannot duplicate it across redeliveries.
      await recordBillingEvent(tableName, {
        kind: "dispute",
        eventId: dispute.id,
        userId,
        stripeCustomerId: customerId,
        chargeId: dispute.charge ?? null,
        amountCents: dispute.amount ?? 0,
        currency: (dispute.currency ?? BILLING_CURRENCY).toUpperCase(),
        reason: dispute.reason ?? null,
        status: dispute.status ?? "needs_response",
        // Deterministic timestamp so a redelivery yields the same SK and cannot
        // create a duplicate finance row (L14). dispute.created is normally
        // present; fall back to the disputed charge's created (stable across
        // retries) before resorting to wall-clock now.
        createdAt:
          isoFromUnix(dispute.created) ??
          isoFromUnix(chargeCreatedUnix) ??
          new Date().toISOString(),
      });
      // An erased account has no access left to revoke: the finance row above is
      // the complete outcome.
      const accountDeleted = await isDeletedAccountEvent(deletedAccountPort, {
        userId,
        customerId,
        customerMapped: userId !== null,
      });
      const disputeOutcome = accountDeleted
        ? "record_only"
        : classifyDisputeResolution(customerId, userId);
      if (disputeOutcome === "retry") {
        // The charge HAS a customer but the customer→user map has not propagated
        // yet (it is written by the first PRO event on this same webhook surface,
        // and Stripe does not guarantee delivery order). Throw 500 — exactly like
        // every other handler that resolves a user from a present customer — so
        // the event is NOT completed (status stays PROCESSING, lease expires) and a
        // Stripe redelivery reprocesses it once the mapping lands. Completing here
        // would permanently drop the access-revocation: a chargebacked user would
        // keep Pro forever because the "done" claim short-circuits every retry.
        throw new BookApiError(
          500,
          "user_resolution_failed",
          `charge.dispute.created: could not resolve user for customer ${customerId}; dispute ${dispute.id} not yet revocable`
        );
      }
      if (disputeOutcome === "revoke") {
        await updateUserEntitlementFromStripe(tableName, {
          userId: userId as string,
          plan: "FREE",
          proStatus: "canceled",
          stripeCustomerId: customerId ?? undefined,
          // Sticky chargeback marker — refuses any later PRO re-activation
          // (stale invoice.paid / subscription.* reordered after the dispute)
          // until the dispute is won (L13).
          setDisputeOpen: true,
          // Passed for uniformity; the dispute write is exempt from the
          // event-ordering high-water mark (the sticky disputeOpen marker is the
          // guard here, not lastStripeEventAt) — see stripe-entitlement-write-core.
          stripeEventCreatedAt: event.created,
        });
        // Guarantee the sticky marker even when the combined write above is
        // refused by the proSource guard (non-stripe-PRO account). Un-gated by
        // proSource; idempotent, so harmless on the stripe-source path where the
        // marker was already set atomically with the downgrade.
        await setEntitlementDisputeMarker(tableName, userId as string, true);
      }
      // disputeOutcome === "record_only": the charge genuinely carries no customer,
      // or its account was erased. The finance row above is the complete
      // outcome; fall through to completeStripeWebhookEvent (retrying is futile).
    } else if (event.type === "charge.dispute.closed") {
      // A dispute resolved. If we WON, the chargeback was reversed in our favor,
      // so lift the sticky marker that blocks PRO re-activation (L13). A LOST
      // dispute leaves the marker in place — access stays revoked. We do not
      // auto-restore Pro here; the user must re-subscribe (a fresh invoice.paid
      // /customer.subscription.* will then be allowed through the cleared guard).
      const dispute = event.data.object as {
        charge?: string | null;
        status?: string | null;
      };
      if (dispute.status === "won" && typeof dispute.charge === "string") {
        const charge = await stripe.charges.retrieve(dispute.charge);
        const customerId =
          typeof charge.customer === "string" ? charge.customer : null;
        const userId = customerId
          ? await getUserIdByStripeCustomer(tableName, customerId)
          : null;
        if (
          userId &&
          !(await isDeletedAccountEvent(deletedAccountPort, { userId, customerId, customerMapped: true }))
        ) {
          await updateUserEntitlementFromStripe(tableName, {
            userId,
            // Leave the plan as-is (FREE/canceled from the downgrade); only
            // clear the marker so a future legitimate re-subscribe can activate.
            plan: "FREE",
            proStatus: "canceled",
            stripeCustomerId: customerId ?? undefined,
            clearDisputeOpen: true,
            stripeEventCreatedAt: event.created,
          });
          // Symmetric to dispute-created: guarantee the marker is lifted even
          // when the combined write is refused by the proSource guard (a marker
          // we planted on a non-stripe-PRO account), so a won dispute always
          // restores the ability to legitimately re-subscribe via Stripe.
          await setEntitlementDisputeMarker(tableName, userId, false);
        }
      }
    } else if (event.type === "customer.deleted") {
      // Customer wiped from Stripe. Downgrade the user (subject to the
      // proSource guard inside updateUserEntitlementFromStripe — license
      // users won't be touched).
      const customer = event.data.object as { id: string };
      const userId = await getUserIdByStripeCustomer(tableName, customer.id);
      if (userId) {
        await updateUserEntitlementFromStripe(tableName, {
          userId,
          plan: "FREE",
          proStatus: "canceled",
          stripeEventCreatedAt: event.created,
        });
      }
    } else {
      // Unhandled event type. We still record it as processed below (so Stripe
      // stops retrying an event we will never act on), but log it so a newly
      // relevant event type isn't silently swallowed during future work.
      logger.warn("stripe_webhook_unhandled_event_type", { eventType: event.type });
    }

    // Complete the lease only AFTER all side effects above succeed: flip the
    // PROCESSING marker to DONE and REMOVE its TTL so the idempotency record is
    // kept forever (#10). If any side effect threw, we never reach here — the
    // marker stays PROCESSING with a finite TTL and a Stripe retry reclaims it
    // once the lease expires, so a failure can NEVER permanently mark the event
    // processed (preserving the prior retry-after-failure guarantee).
    await completeStripeWebhookEvent(tableName, event.id);

    return bookOk({ received: true });
    } catch (err) {
      // Release our PROCESSING lease so a Stripe retry can re-claim and reprocess
      // immediately rather than waiting out the full lease. Conditional on
      // PROCESSING, so a marker already flipped to DONE is never deleted.
      await releaseStripeWebhookClaim(tableName, event.id).catch(() => {});
      // Fire-and-forget so a metrics outage never masks the underlying error.
      await putOpsMetric("StripeWebhookFailure", 1, {
        type: event.type ?? "unknown",
      }).catch(() => {});
      throw err;
    }
  }, { skipOriginCheck: true });
}
