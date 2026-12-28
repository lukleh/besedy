import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import DashboardContent from "./dashboard-content";

export default async function AdminDashboard() {
  await requireSpravaPage("overview");

  return <DashboardContent />;
}
