import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import ClientErrorsContent from "./client-errors-content";

export default async function ClientErrorsPage() {
  await requireAdminPageAccess();

  return <ClientErrorsContent />;
}
