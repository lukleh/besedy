import { requireSpravaPage } from "@/lib/access/require-sprava-page";
import TranscriptOrderingContent from "./transcript-ordering-content";

/**
 * Admin page for managing transcript source ordering.
 * Requires: superadmin or admin role
 */
export default async function TranscriptsPage() {
  await requireSpravaPage("transcripts");

  return <TranscriptOrderingContent />;
}
