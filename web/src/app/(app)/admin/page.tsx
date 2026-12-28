import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import DashboardContent from "./dashboard-content";

export default async function AdminDashboard() {
  await requireAdminPageAccess();

  return <DashboardContent />;
}
