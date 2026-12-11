import { z } from "zod";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  textSnapshotSchema,
  buildTextIndexSchema,
  buildTextIndex,
  searchTextIndexSchema,
  searchTextIndex,
  conceptTextIndexSchema,
  searchConceptTextIndex,
} from "./text-index.js";
import { ReadCubeError } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const currentTextSnapshotSchema = z
  .object({
    libraryId: id,
    paperIds: z
      .array(id)
      .min(1)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length),
    localFiles: z
      .array(
        z
          .object({ paperId: id, sha256: z.string().regex(/^[a-f0-9]{64}$/i), path: z.string().refine(isAbsolute) })
          .strict(),
      )
      .max(500),
  })
  .strict();
type Paper = {
  id: string;
  collection_id: string;
  deleted: boolean;
  article: { title?: string | null | undefined };
  user_data: { notes?: string | null | undefined };
  files: { sha256: string; size: number; file_type?: string | null | undefined }[];
};
type Source = { readonly sessionGeneration: number; getPaper(libraryId: string, paperId: string): Promise<Paper> };

/** Two current reads of a small explicitly selected scope; no library-wide
 * download, local path discovery, or inference from the legacy database. */
export async function currentTextSnapshot(source: Source, request: z.infer<typeof currentTextSnapshotSchema>) {
  const input = currentTextSnapshotSchema.parse(request);
  const bindings = new Map<string, string>();
  for (const file of input.localFiles) {
    const key = `${file.paperId}:${file.sha256.toLowerCase()}`;
    if (!input.paperIds.includes(file.paperId) || bindings.has(key))
      throw new ReadCubeError("invalid_local_file_binding");
    bindings.set(key, file.path);
  }
  const generation = source.sessionGeneration;
  async function read() {
    const records: z.infer<typeof textSnapshotSchema>["records"] = [];
    const problems: { recordId: string; reason: string }[] = [];
    const found = new Set<string>();
    for (const paperId of input.paperIds) {
      const paper = await source.getPaper(input.libraryId, paperId);
      if (paper.id !== paperId || paper.collection_id !== input.libraryId)
        throw new ReadCubeError("snapshot_record_identity_mismatch");
      if (paper.deleted) {
        problems.push({ recordId: paperId, reason: "record_deleted" });
        continue;
      }
      if (paper.user_data.notes === undefined)
        problems.push({ recordId: paperId, reason: "record_notes_projection_unknown" });
      if (paper.files.some((file) => file.file_type == null))
        problems.push({ recordId: paperId, reason: "file_type_projection_unknown" });
      const files = paper.files
        .filter((file) => file.file_type?.toLowerCase() === "pdf")
        .map((file) => {
          const key = `${paperId}:${file.sha256.toLowerCase()}`;
          found.add(key);
          return { sha256: file.sha256.toLowerCase(), bytes: file.size, path: bindings.get(key) ?? null };
        })
        .sort((a, b) => a.sha256.localeCompare(b.sha256));
      records.push({ id: paperId, title: paper.article.title ?? null, notes: paper.user_data.notes ?? null, files });
    }
    for (const [key] of bindings)
      if (!found.has(key)) throw new ReadCubeError("local_binding_not_current_attached_pdf");
    return { records, problems };
  }
  const first = await read(),
    second = await read();
  if (generation !== source.sessionGeneration) throw new ReadCubeError("snapshot_session_changed");
  if (!isDeepStrictEqual(first, second)) throw new ReadCubeError("snapshot_source_changed");
  return {
    snapshot: textSnapshotSchema.parse({
      libraryId: input.libraryId,
      observedAt: new Date().toISOString(),
      complete: second.problems.length === 0,
      records: second.records,
    }),
    problems: second.problems,
    verification:
      "two current service reads of explicit selected records; local bytes are verified separately by index build/search",
    scope: "selected-records-only",
  };
}

export const buildCurrentTextIndexSchema = currentTextSnapshotSchema
  .extend(buildTextIndexSchema.omit({ snapshot: true }).shape)
  .strict();
export async function buildCurrentTextIndex(source: Source, request: z.infer<typeof buildCurrentTextIndexSchema>) {
  const input = buildCurrentTextIndexSchema.parse(request);
  const fresh = await currentTextSnapshot(source, {
    libraryId: input.libraryId,
    paperIds: input.paperIds,
    localFiles: input.localFiles,
  });
  const built = await buildTextIndex({
    destination: input.destination,
    snapshot: fresh.snapshot,
    pdftotextPath: input.pdftotextPath,
    maxFileBytes: input.maxFileBytes,
    maxPagesPerFile: input.maxPagesPerFile,
    maxTextBytesPerFile: input.maxTextBytesPerFile,
  });
  return {
    ...built,
    currentServiceVerification: fresh.verification,
    snapshotProblems: fresh.problems,
    scope: fresh.scope,
  };
}
export const searchCurrentTextIndexSchema = currentTextSnapshotSchema
  .extend(searchTextIndexSchema.omit({ currentSnapshot: true }).shape)
  .strict();
export async function searchCurrentTextIndex(source: Source, request: z.infer<typeof searchCurrentTextIndexSchema>) {
  const { libraryId, paperIds, localFiles, ...query } = searchCurrentTextIndexSchema.parse(request);
  const fresh = await currentTextSnapshot(source, { libraryId, paperIds, localFiles });
  return {
    ...(await searchTextIndex({ ...query, currentSnapshot: fresh.snapshot })),
    currentServiceVerification: fresh.verification,
    snapshotProblems: fresh.problems,
    scope: fresh.scope,
  };
}
export const searchCurrentConceptIndexSchema = currentTextSnapshotSchema
  .extend(conceptTextIndexSchema.omit({ currentSnapshot: true }).shape)
  .strict();
export async function searchCurrentConceptIndex(
  source: Source,
  request: z.infer<typeof searchCurrentConceptIndexSchema>,
) {
  const { libraryId, paperIds, localFiles, ...query } = searchCurrentConceptIndexSchema.parse(request);
  const fresh = await currentTextSnapshot(source, { libraryId, paperIds, localFiles });
  return {
    ...(await searchConceptTextIndex({ ...query, currentSnapshot: fresh.snapshot })),
    currentServiceVerification: fresh.verification,
    snapshotProblems: fresh.problems,
    scope: fresh.scope,
  };
}
