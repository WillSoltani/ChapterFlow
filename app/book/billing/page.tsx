import type { Metadata } from "next";
import { requireDashboardAccess } from "@/app/_lib/require-dashboard-access";
import { BillingManagementClient } from "@/app/book/billing/BillingManagementClient";

export const metadata: Metadata = {
  title: "Billing",
};

/**
 * Signed-in billing management. /account/billing and /account redirect here
 * (lib/legal-urls.ts). /book is a middleware-protected prefix, so a signed-out
 * visitor signs in and returns to this page; requireDashboardAccess covers the
 * cases middleware cannot (an invalid token, a deactivated account).
 */
export default async function BillingPage() {
  await requireDashboardAccess();
  return <BillingManagementClient />;
}
