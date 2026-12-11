import { z } from "zod";

// All choices are explicit. Identity/version evidence is an assertion from the
// caller's inspected source, not something that a PDF header can establish.
export const attachmentInputSchema = z
  .object({
    libraryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    paperId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    path: z.string().min(1),
    fileName: z
      .string()
      .min(1)
      .max(240)
      .refine((name) => !/[\\/\x00-\x1f]/.test(name) && name !== "." && name !== ".."),
    maxBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024),
    role: z.enum(["primary", "supplement"]),
    primaryPolicy: z.enum(["require-missing", "replace-exact-previewed"]),
    mediaType: z.enum(["pdf", "xlsx", "zip", "csv", "text"]),
    version: z.enum(["version-of-record", "accepted-manuscript", "preprint", "supplement", "unknown"]),
    sourceUrl: z.string().url().nullable(),
    identity: z.union([
      z
        .object({ doi: z.string().min(1), evidence: z.string().trim().min(1).max(2000), confirmed: z.literal(true) })
        .strict(),
      z
        .object({
          doi: z.null(),
          title: z.string().trim().min(1).max(2000),
          evidence: z.string().trim().min(1).max(2000),
          confirmed: z.literal(true),
        })
        .strict(),
    ]),
  })
  .strict();
export type AttachmentInput = z.infer<typeof attachmentInputSchema>;

export const pendingAttachmentRecoverySchema = z
  .object({
    preview: z.record(z.string(), z.unknown()),
    receipt: z.record(z.string(), z.unknown()),
    paperBefore: z.record(z.string(), z.unknown()),
  })
  .strict();
