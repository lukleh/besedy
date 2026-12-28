/**
 * Action categories for badge styling
 */
const ACTION_CATEGORIES = {
  auth: ["LOGIN", "LOGOUT", "LOGIN_FAILED"],
  admission: [
    "PORTAL_ADMISSION_CREATED",
    "PORTAL_ADMISSION_UPDATED",
    "PORTAL_ADMISSION_CLAIMED",
    "PORTAL_ADMISSION_REVOKED",
    "PORTAL_ADMISSION_RESET",
    "PENDING_CATALOG_GRANT_CREATED",
    "PENDING_CATALOG_GRANT_UPDATED",
    "PENDING_CATALOG_GRANT_REVOKED",
    "PENDING_CATALOG_GRANT_CONSUMED",
  ],
  user: ["USER_ADDED", "USER_ACTIVATED", "USER_BLOCKED", "USER_UNBLOCKED"],
  admin: ["ADMIN_ROLE_GRANTED", "ADMIN_ROLE_REVOKED"],
  permission: [
    "CATALOG_ACCESS_GRANTED",
    "CATALOG_ACCESS_UPDATED",
    "CATALOG_ACCESS_REVOKED",
  ],
  data: [
    "CATALOG_VIEWED",
    "AUDIO_STREAMED",
    "AUDIO_DOWNLOADED",
    "TRANSCRIPT_VIEWED",
    "TRANSCRIPT_DOWNLOADED",
  ],
  content: ["METADATA_UPDATED", "METADATA_VERIFIED"],
  security: ["ACCESS_DENIED", "SUPERADMIN_ACCESS"],
};

export function getActionBadgeVariant(
  action: string
): "default" | "secondary" | "destructive" | "outline" {
  if (ACTION_CATEGORIES.security.includes(action)) return "destructive";
  if (ACTION_CATEGORIES.auth.includes(action)) return "default";
  if (ACTION_CATEGORIES.data.includes(action)) return "secondary";
  return "outline";
}

export function getOutcomeBadgeVariant(
  outcome: string
): "default" | "secondary" | "destructive" | "outline" {
  if (outcome === "failure" || outcome === "denied") return "destructive";
  if (outcome === "info") return "secondary";
  if (outcome === "changed") return "outline";
  return "default";
}

export function formatDomainLabel(domain: string): string {
  return domain
    .split("_")
    .map((word) => word.charAt(0) + word.slice(1))
    .join(" ");
}

export function formatActionLabel(action: string): string {
  return action
    .split("_")
    .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
    .join(" ");
}
