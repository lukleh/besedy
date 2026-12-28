import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import AuditContent from "./audit-content";

export default async function AuditPage() {
  await requireAdminPageAccess();

  return <AuditContent />;
}
