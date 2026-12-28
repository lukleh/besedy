import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import ClientErrorsContent from "./client-errors-content";

export default async function ClientErrorsPage() {
  await requireSpravaPage("clientErrors");

  return <ClientErrorsContent />;
}
