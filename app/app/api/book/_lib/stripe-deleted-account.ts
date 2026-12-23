import type { AccountStatusItem } from "./types";

/**
 * Does a Stripe event belong to an account that was deleted?
 *
 * Deleting an account cancels its subscription and deletes the Stripe customer,
 * and Stripe reports both, so events for a deleted account are normal. Writing
 * them would put billing data back into an erased account; failing them would make
 * Stripe retry for three days.
 *
 * Two facts answer the question. From the moment the owner closes the account
 * until 24 hours after the erasure, the account status row says so. After that
 * nothing here knows the account any more, but Stripe still answers that the
 * customer is deleted. That answer counts only for a customer we no longer map to
 * an account: a customer somebody removed in Stripe while the account lives on
 * must still cost that account its plan. An unmapped customer that exists is NOT a
 * deleted account: its mapping may simply not have been written yet, and the
 * caller must let Stripe retry.
 */
export type DeletedAccountPort = {
  /** The stored account status, or null when there is none. */
  accountStatus: (
    userId: string
  ) => Promise<Pick<AccountStatusItem, "status" | "statusReason"> | null>;
  /** True when Stripe reports the customer as deleted. */
  customerDeleted: (customerId: string) => Promise<boolean>;
};

/**
 * The reasons under which an account's data is being erased. The status "deleted"
 * alone is not enough: an admin can close an account without erasing it, and
 * reactivate it later.
 */
const ERASURE_REASONS: ReadonlySet<string> = new Set([
  "user_requested",
  "hard_erasure_in_progress",
  "hard_erasure_completed",
]);

export async function isDeletedAccountEvent(
  port: DeletedAccountPort,
  event: {
    /** The user the event names, or else the user its customer is mapped to. */
    userId: string | null;
    customerId: string | null;
    /** We still map the customer to an account. */
    customerMapped: boolean;
  }
): Promise<boolean> {
  if (event.userId) {
    const account = await port.accountStatus(event.userId);
    if (account?.status === "deleted" && ERASURE_REASONS.has(account.statusReason ?? "")) return true;
  }
  if (event.customerMapped || !event.customerId) return false;
  // Unsure means "not deleted": the caller then behaves as it always did.
  return port.customerDeleted(event.customerId).catch(() => false);
}
