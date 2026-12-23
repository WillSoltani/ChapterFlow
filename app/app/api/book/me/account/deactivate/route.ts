import "server-only";
import { requireUser } from "@/app/app/api/_lib/auth";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { getAccountStatus, getUserEntitlement, setAccountStatus } from "@/app/app/api/book/_lib/repo";
import { getStripeClient } from "@/app/app/api/book/_lib/stripe-service";
import {
  captureStripeCancelFailure,
  recordOpsFailure,
} from "@/app/app/api/book/_lib/ops-failure-repo";
import { revokeUserSessions } from "@/app/app/api/book/_lib/cognito-admin";

export const runtime = "nodejs";

/**
 * POST /app/api/book/me/account/deactivate
 *
 * Soft-deactivates the user's account. Data is preserved but the account
 * becomes non-functional. The user can reactivate by signing back in.
 *
 * If the user has an active Stripe subscription, it's set to cancel at
 * period end so they aren't charged again.
 */
export async function POST(req: Request) {
  return withBookApiErrors(req, async () => {
    const user = await requireUser();
    const tableName = await getBookTableName();

    // A deletion is final. Without this a stale tab or a repeated tap could turn
    // a deleted account into a deactivated one, which the next request reopens.
    if ((await getAccountStatus(tableName, user.sub))?.status === "deleted") {
      return bookOk({ success: true, redirectTo: "/auth/logout" });
    }

    // Capture current plan info before deactivation
    const entitlement = await getUserEntitlement(tableName, user.sub);

    // Set account status to deactivated
    await setAccountStatus(tableName, user.sub, "deactivated", {
      statusReason: "user_requested",
      previousPlan: entitlement?.plan,
      previousProSource: entitlement?.proSource,
    });

    // Revoke Cognito sessions (parity with self-delete, #5 Tier 2): deactivating
    // is a "lock my account now" action, so the user's outstanding refresh
    // tokens should die immediately rather than letting a stale credential
    // silently auto-reactivate via /auth/refresh → requireActiveBookUser. The
    // user can still sign back in to reactivate (that's an explicit re-auth).
    // Best-effort, runs AFTER the status write, never fails the deactivate.
    await revokeUserSessions(user.sub, async (error) => {
      await recordOpsFailure(tableName, {
        kind: "cognito_global_signout",
        context: "account_deactivate",
        userId: user.sub,
        errorCode: (error as { name?: string; code?: string })?.code ?? (error as { name?: string })?.name,
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    });

    // Cancel Stripe subscription at period end if active. A failure must NOT
    // block deactivation, but it's recorded for operator follow-up (admin Ops
    // dashboard) and emits a CloudWatch metric rather than being swallowed.
    if (entitlement?.stripeSubscriptionId && entitlement.proStatus === "active") {
      try {
        const stripe = await getStripeClient();
        await stripe.subscriptions.update(entitlement.stripeSubscriptionId, {
          cancel_at_period_end: true,
        });
      } catch (error) {
        await captureStripeCancelFailure(tableName, {
          kind: "stripe_cancel_at_period_end",
          context: "account_deactivate",
          userId: user.sub,
          subscriptionId: entitlement.stripeSubscriptionId,
          stripeCustomerId: entitlement.stripeCustomerId,
          error,
        });
      }
    }

    return bookOk({ success: true, redirectTo: "/auth/logout" });
  });
}
