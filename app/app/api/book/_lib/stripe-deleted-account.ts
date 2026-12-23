/**
 * Does a Stripe event belong to an account that was deleted?
 *
 * Deleting an account cancels its subscription and deletes the Stripe customer,
 * and Stripe reports both, so events for a deleted account are normal. Writing
 * them would put billing data back into an erased account; failing them would make
 * Stripe retry for three days.
 *
 * Two facts answer the question. While the erasure runs, and for 24 hours after,
 * the account status row says "deleted". After that nothing here knows the
 * account any more, but Stripe still answers that the customer is deleted. An
 * unmapped customer that exists is NOT a deleted account: its mapping may simply
 * not have been written yet, and the caller must let Stripe retry.
 */
export type DeletedAccountPort = {
  /** The stored account status, or null when there is none. */
  accountStatus: (userId: string) => Promise<string | null>;
  /** True when Stripe reports the customer as deleted. */
  customerDeleted: (customerId: string) => Promise<boolean>;
};

export async function isDeletedAccountEvent(
  port: DeletedAccountPort,
  event: {
    userId: string | null;
    customerId: string | null;
    /** The user id came from the event itself, so it outlives our own records. */
    userIdFromEvent?: boolean;
  }
): Promise<boolean> {
  if (event.userId && (await port.accountStatus(event.userId)) === "deleted") return true;
  if (event.userId && !event.userIdFromEvent) return false;
  if (!event.customerId) return false;
  // Unsure means "not deleted": the caller then behaves as it always did.
  return port.customerDeleted(event.customerId).catch(() => false);
}
