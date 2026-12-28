import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import UserDetailLoader from "./user-detail-loader";

export default async function UserDetailPage() {
  await requireSpravaPage("users");

  return <UserDetailLoader />;
}
