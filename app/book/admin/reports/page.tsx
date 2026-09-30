import { requireDashboardAccess } from "@/app/_lib/require-dashboard-access";
import { ModerationReportsClient } from "@/app/book/admin/_clients/ModerationReportsClient";

/**
 * `/book/admin/reports` — CR1-ungated-branch-review-05.
 *
 * Renders inside `app/book/admin/layout.tsx`'s admin-group gate (the same
 * pattern `app/book/admin/scenarios/page.tsx` follows); this route adds no
 * gate of its own beyond the belt-and-suspenders `requireDashboardAccess()`
 * call every admin page under this tree makes.
 */
export default async function AdminReportsPage() {
  await requireDashboardAccess();
  return <ModerationReportsClient />;
}
