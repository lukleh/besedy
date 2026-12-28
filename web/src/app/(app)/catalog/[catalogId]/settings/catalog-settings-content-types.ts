import { z } from "zod";
import type { CatalogSettingsCards } from "@/lib/catalog/settings-cards";

export interface CatalogConfig {
  id: string;
  label: string | null;
  archivedCatalogPath: string;
  metadataCatalogPath: string;
  duplicatesCatalogPath: string | null;
  transcriptsPath: string | null;
  isActive: boolean;
  createdAt: string;
}

export interface CatalogConfigDraft {
  label: string;
  archivedCatalogPath: string;
  metadataCatalogPath: string;
  duplicatesCatalogPath: string;
}

export interface EventCatalogHealth {
  workflowGroupId: string;
  totalEvents: number;
  releasedEvents: number;
  unreleasedEvents: number;
  zeroRecordingEvents: number;
  missingPrimaryEvents: number;
  unassignedRecordings: number;
}

export interface CatalogSyncResult {
  groupId: string;
  status: "success" | "skipped" | "error";
  changedSources: string[];
  error?: string;
}

export interface CatalogSyncResponse {
  ok: boolean;
  results: CatalogSyncResult[];
}

export const catalogConfigSchema = z.object({
  id: z.string(),
  label: z.string().nullable(),
  archivedCatalogPath: z.string(),
  metadataCatalogPath: z.string(),
  duplicatesCatalogPath: z.string().nullable(),
  transcriptsPath: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: z.string(),
});

export const eventCatalogHealthSchema = z.object({
  workflowGroupId: z.string(),
  totalEvents: z.number(),
  releasedEvents: z.number(),
  unreleasedEvents: z.number(),
  zeroRecordingEvents: z.number(),
  missingPrimaryEvents: z.number(),
  unassignedRecordings: z.number(),
});

export const catalogSyncResultSchema = z.object({
  groupId: z.string(),
  status: z.enum(["success", "skipped", "error"]),
  changedSources: z.array(z.string()),
  error: z.string().optional(),
});

export const catalogSyncResponseSchema = z.object({
  ok: z.boolean(),
  results: z.array(catalogSyncResultSchema),
});

export interface CatalogSettingsContentProps {
  catalogId: string;
  cards: CatalogSettingsCards;
  /** Paths and the default and active flags are for system admins only. */
  canEditPathsAndFlags?: boolean;
  skipCatalogValidation?: boolean;
}
