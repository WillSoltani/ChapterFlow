import "server-only";
import { requireUser, requireRecentAuth } from "@/app/app/api/_lib/auth";
import { bookOk, withBookApiErrors } from "@/app/app/api/book/_lib/http";
import { BookApiError } from "@/app/app/api/book/_lib/errors";
import { getBookTableName } from "@/app/app/api/book/_lib/env";
import { getUserEntitlement, setAccountStatus } from "@/app/app/api/book/_lib/repo";
import { getStripeClient } from "@/app/app/api/book/_lib/stripe-service";
import {
  captureStripeCancelFailure,
  recordOpsFailure,
} from "@/app/app/api/book/_lib/ops-failure-repo";
import { NO_COGNITO_USER, revokeUserSessions } from "@/app/app/api/book/_lib/cognito-admin";
import { revokeAppleIdentityOnDelete } from "@/app/app/api/book/_lib/apple-auth";
import { STRIPE_REQUEST_LIMITS } from "@/app/app/api/book/_lib/account-erasure";
import { eraseAfterSelfDelete } from "@/app/app/api/book/_lib/self-delete-erasure";
import { cancelStripeSubscriptionOnDelete } from "./stripe-cancel-core";

export const runtime = "nodejs";

/** Step-up window: self-delete requires a sign-in within the last 10 minutes. */
const DELETE_MAX_AUTH_AGE_MINUTES = 10;

/**
 * POST /app/api/book/me/account/delete
 *
 * Closes the user's account and permanently erases its data (`eraseUserData`).
 * There is no way back, for the user or for an admin.
 *
 * Requires body: { confirm: "DELETE" } as a server-side safety guard.
 *
 * The status write closes the account; everything after it is clean-up that never
 * changes the reply. In order: sessions are revoked, the Sign in with Apple token
 * is revoked, a Stripe subscription that can still bill is cancelled at once, and
 * then the data is erased, last, because the other steps read rows it removes.
 *
 * Safe to repeat: a client that timed out can send the request again, and an
 * unfinished erasure continues from where it stopped. See
 * docs/ACCOUNT_LIFECYCLE.md for what an operator sees and does.
 */
export async function POST(req: Request) {
  const startedAtMs = Date.now();
  return withBookApiErrors(req, async () => {
    const user = await requireUser();

    // Step-up auth (#5): deleting an account is destructive and irreversible by
    // the user. Require a recent sign-in so a walk-up / stolen-cookie attacker
    // on a long-lived session can't nuke the account. On a stale session this
    // throws AuthError("REAUTH_REQUIRED") → 401 reauth_required; the client
    // forces a fresh login and retries.
    requireRecentAuth(user, DELETE_MAX_AUTH_AGE_MINUTES);

    // Server-side confirmation guard
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      body = {};
    }
    if (
      !body ||
      typeof body !== "object" ||
      (body as Record<string, unknown>).confirm !== "DELETE"
    ) {
      throw new BookApiError(
        400,
        "confirmation_required",
        'Request body must include { "confirm": "DELETE" }.'
      );
    }

    const tableName = await getBookTableName();

    // Capture current plan info before deletion
    const entitlement = await getUserEntitlement(tableName, user.sub);

    // Close the account. From here on every guarded route answers 403, and the
    // reply is a success whatever happens below.
    await setAccountStatus(tableName, user.sub, "deleted", {
      statusReason: "user_requested",
      previousPlan: entitlement?.plan,
      previousProSource: entitlement?.proSource,
    });

    await eraseAfterSelfDelete({
      tableName,
      userId: user.sub,
      startedAtMs,
      before: async () => {
        // Revoke the Cognito session globally so a stolen/long-lived refresh
        // token can't silently re-mint a session for a closed account. Best-
        // effort: it MUST NOT fail the delete — a revoke error is recorded as an
        // ops-failure for operator follow-up only. On a repeated request the
        // user is gone from the pool already; no session can exist, so that is
        // not a failure.
        await revokeUserSessions(user.sub, async (error) => {
          const name = (error as { name?: string })?.name;
          if (name === NO_COGNITO_USER) return;
          await recordOpsFailure(tableName, {
            kind: "cognito_global_signout",
            context: "account_delete",
            userId: user.sub,
            errorCode: (error as { code?: string })?.code ?? name,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        });

        // Sign in with Apple: App Review REQUIRES that deleting an account also
        // revokes the user's Apple token. Best-effort and non-blocking. Skips
        // cleanly when the user has no linked Apple identity or no revocable
        // token is held; a genuine revoke failure (Apple-linked + token present
        // + Apple returned an error) is recorded as an ops-failure, and the
        // erasure then keeps the token so a repeat can revoke it. See
        // docs/ios/APPLE-AUTH.md.
        const appleRevoke = await revokeAppleIdentityOnDelete(tableName, user.sub);
        if (appleRevoke.status === "failed") {
          await recordOpsFailure(tableName, {
            kind: "apple_token_revoke",
            context: "account_delete",
            userId: user.sub,
            errorMessage: appleRevoke.error,
          });
        }

        // Cancel the Stripe subscription immediately unless Stripe says it is
        // already finished (past_due, unpaid and paused can still bill; the local
        // proStatus does not distinguish them). A failure must NOT block the
        // deletion, but it must NOT be swallowed either — record it for operator
        // follow-up (admin Ops dashboard) and emit a CloudWatch metric.
        if (entitlement?.stripeSubscriptionId) {
          try {
            const stripe = await getStripeClient();
            await cancelStripeSubscriptionOnDelete(
              {
                retrieve: (id) => stripe.subscriptions.retrieve(id, {}, STRIPE_REQUEST_LIMITS),
                cancel: (id) => stripe.subscriptions.cancel(id, {}, STRIPE_REQUEST_LIMITS),
              },
              entitlement.stripeSubscriptionId
            );
          } catch (error) {
            await captureStripeCancelFailure(tableName, {
              kind: "stripe_cancel",
              context: "account_delete",
              userId: user.sub,
              subscriptionId: entitlement.stripeSubscriptionId,
              stripeCustomerId: entitlement.stripeCustomerId,
              error,
            });
          }
        }

        return { appleRevoke: appleRevoke.status };
      },
    });

    return bookOk({ success: true, redirectTo: "/auth/logout" });
  });
}
