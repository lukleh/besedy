import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import AuditDetailLoader from "./audit-detail-loader";

export default async function AuditDetailPage() {
  await requireSpravaPage("operations");

  return <AuditDetailLoader />;
}
