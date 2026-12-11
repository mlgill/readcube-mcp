import { z } from "zod";

export const bibliographicDateSchema = z.string().refine((value) => {
  if (value === "") return true;
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value)) return false;
  const parts = value.split("-").map(Number);
  if (parts.length === 1) return true;
  if (parts[1]! < 1 || parts[1]! > 12) return false;
  if (parts.length === 2) return true;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Explicit calendar date required");

// Published bibliography importer feeds these fields to bulkPost with resolution
// disabled. No identifiers, user data, attachments or arbitrary keys accepted.
export const manualRecordSchema = z
  .object({
    article: z
      .object({
        title: z.string().trim().min(1).max(2000),
        authors: z.array(z.string().trim().min(1).max(500)).max(100),
        year: z.string().regex(/^\d{4}$|^$/),
        journal: z.string().trim().max(1000),
      })
      .strict(),
    custom_metadata: z.object({ date: bibliographicDateSchema }).strict(),
  })
  .strict()
  .refine(
    (value) => value.custom_metadata.date === "" || value.custom_metadata.date.slice(0, 4) === value.article.year,
    "Date and year must agree",
  );
export type ManualRecord = z.infer<typeof manualRecordSchema>;
