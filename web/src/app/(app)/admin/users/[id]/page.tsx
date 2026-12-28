import { requireAdminPageAccess } from "@/lib/access/require-admin-page";
import UserDetailLoader from "./user-detail-loader";

export default async function UserDetailPage() {
  await requireAdminPageAccess();

  return <UserDetailLoader />;
}
