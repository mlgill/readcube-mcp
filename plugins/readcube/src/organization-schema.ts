import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const metadataRepairFieldsSchema = z.object({
  title: z.string().trim().min(1).max(2000).optional(),
  authors: z.array(z.string().trim().min(1).max(500)).min(1).max(100).optional(),
  journal: z.string().trim().min(1).max(1000).optional(),
}).strict().refine(fields => Object.values(fields).some(value => value !== undefined), "An explicit field repair is required");
export type MetadataRepairFields = z.infer<typeof metadataRepairFieldsSchema>;
export const organizationActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create-list"), name: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("rename-list"), listId: id, name: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("add-list-items"), listId: id, paperIds: z.array(id).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("remove-list-items"), listId: id, paperIds: z.array(id).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("move-list-items"), destinationListId: id, sourceListIds: z.array(id).min(1).max(100), paperIds: z.array(id).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("add-tags"), paperId: id, tags: z.array(z.string().trim().min(1).max(200)).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("remove-tags"), paperIds: z.array(id).min(1).max(100), tags: z.array(z.string().trim().min(1).max(200)).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("rename-tag"), paperIds: z.array(id).min(1).max(100), tag: z.string().trim().min(1).max(200), renameTo: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("set-rating"), paperId: id, rating: z.number().int().min(1).max(5).nullable() }).strict(),
  z.object({ kind: z.literal("repair-metadata"), paperId: id, fields: metadataRepairFieldsSchema,
    evidence: z.string().trim().min(1).max(2000) }).strict(),
]);
export type OrganizationAction = z.infer<typeof organizationActionSchema>;
