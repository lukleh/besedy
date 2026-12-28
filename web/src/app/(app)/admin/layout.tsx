import { requireAnySpravaPage } from "@/lib/access/require-sprava-page";
import AdminLayoutClient from "./admin-layout-client";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { pageIds } = await requireAnySpravaPage();

  return <AdminLayoutClient pageIds={pageIds}>{children}</AdminLayoutClient>;
}
