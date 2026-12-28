import UsersPageContent from "./users-content";
import { requireSpravaPage } from "@/lib/access/require-sprava-page";

export default async function UsersPage() {
  await requireSpravaPage("users");

  return <UsersPageContent />;
}
