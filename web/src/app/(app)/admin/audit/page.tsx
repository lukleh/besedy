import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import AuditContent from "./audit-content";

export default async function AuditPage() {
  await requireSpravaPage("audit");

  return <AuditContent />;
}
