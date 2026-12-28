import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import AuditDetailLoader from "./audit-detail-loader";

export default async function AuditDetailPage() {
  await requireAdminPageAccess();

  return <AuditDetailLoader />;
}
