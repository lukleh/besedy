import { z } from "zod";
import prisma from "@/lib/db";
import { requireArchiveId } from "@/lib/archive";

const ArchiveRegistrationSchema = z
  .object({
    label: z.string().max(100).nullable().optional(),
    archivedCatalogPath: z.string().min(1).max(500),
    metadataCatalogPath: z.string().min(1).max(500),
    duplicatesCatalogPath: z.string().max(500).nullable().optional(),
  })
  .strict();

/** The name is changed on the web, so an update takes the paths only. */
const ArchivePathsSchema = ArchiveRegistrationSchema.omit({ label: true })
  .partial()
  .refine((paths) => Object.values(paths).some((path) => path !== undefined), {
    message: "Name at least one path to change",
  });

/** Operator-only bootstrap: never rewrite an existing source or grant access. */
export async function registerArchiveSource(input: unknown) {
  const id = requireArchiveId();
  const data = ArchiveRegistrationSchema.parse(input);
  return prisma.workflowGroup.create({ data: { id, ...data } });
}

/** Operator-only: point the configured source, which must exist, at other files. */
export async function updateArchivePaths(input: unknown) {
  const id = requireArchiveId();
  const data = ArchivePathsSchema.parse(input);
  return prisma.workflowGroup.update({ where: { id }, data });
}
