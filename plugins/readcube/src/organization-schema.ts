import { z } from "zod";
import { bibliographicDateSchema } from "./record-schema.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const text = z.string().trim().max(2000);
export const recordMetadataFieldsSchema = z
  .object({
    article: z
      .object({
        year: z
          .string()
          .regex(/^\d{4}$|^$/)
          .optional(),
        volume: text.optional(),
        issue: text.optional(),
        pagination: text.optional(),
        abstract: z.string().max(20000).optional(),
      })
      .strict()
      .optional(),
    ext_ids: z
      .object({
        pmid: z
          .string()
          .regex(/^\d{2,8}$|^$/)
          .optional(),
        pmcid: z
          .string()
          .regex(/^PMC\d+$|^$/)
          .optional(),
        arxiv: z
          .string()
          .regex(/^(?:\d{4}\.\d{4,6}(?:v\d+)?|[a-z-]+\/\d{7}(?:v\d+)?|)$/)
          .optional(),
      })
      .strict()
      .optional(),
    custom_metadata: z
      .object({
        date: bibliographicDateSchema.optional(),
        url: text.optional(),
        publisher: text.optional(),
        title_short: text.optional(),
        language: text.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (fields) => Object.values(fields).some((group) => group && Object.keys(group).length > 0),
    "An explicit field repair is required",
  )
  .refine(
    (fields) =>
      fields.custom_metadata?.date === undefined ||
      (fields.article?.year !== undefined &&
        (fields.custom_metadata.date === ""
          ? fields.article.year === ""
          : /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(fields.custom_metadata.date) &&
            fields.custom_metadata.date.slice(0, 4) === fields.article.year)),
    "Date must include its matching explicit year",
  );
export type RecordMetadataFields = z.infer<typeof recordMetadataFieldsSchema>;
export const metadataRepairFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(2000).optional(),
    authors: z.array(z.string().trim().min(1).max(500)).min(1).max(100).optional(),
    journal: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .refine(
    (fields) => Object.values(fields).some((value) => value !== undefined),
    "An explicit field repair is required",
  );
export type MetadataRepairFields = z.infer<typeof metadataRepairFieldsSchema>;
export const organizationActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create-list"), name: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("rename-list"), listId: id, name: z.string().trim().min(1).max(200) }).strict(),
  z.object({ kind: z.literal("reparent-list"), listId: id, parentId: id.nullable() }).strict(),
  z.object({ kind: z.literal("add-list-items"), listId: id, paperIds: z.array(id).min(1).max(100) }).strict(),
  z.object({ kind: z.literal("remove-list-items"), listId: id, paperIds: z.array(id).min(1).max(100) }).strict(),
  z
    .object({
      kind: z.literal("move-list-items"),
      destinationListId: id,
      sourceListIds: z.array(id).min(1).max(100),
      paperIds: z.array(id).min(1).max(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal("add-tags"),
      paperId: id,
      tags: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal("remove-tags"),
      paperIds: z.array(id).min(1).max(100),
      tags: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rename-tag"),
      paperIds: z.array(id).min(1).max(100),
      tag: z.string().trim().min(1).max(200),
      renameTo: z.string().trim().min(1).max(200),
    })
    .strict(),
  z.object({ kind: z.literal("set-rating"), paperId: id, rating: z.number().int().min(1).max(5).nullable() }).strict(),
  z
    .object({
      kind: z.literal("repair-metadata"),
      paperId: id,
      fields: metadataRepairFieldsSchema,
      evidence: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("repair-record-fields"),
      paperId: id,
      fields: recordMetadataFieldsSchema,
      evidence: z.string().trim().min(1).max(2000),
    })
    .strict(),
]);
export type OrganizationAction = z.infer<typeof organizationActionSchema>;
