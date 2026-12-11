import { z } from "zod";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const libraryFiltersSchema = z
  .object({
    listIds: z.array(id),
    tags: z.array(z.string().min(1)),
    author: z.string().min(1).nullable(),
    year: z
      .object({ min: z.number().int(), max: z.number().int() })
      .refine((v) => v.min <= v.max)
      .nullable(),
    journal: z.string().min(1).nullable(),
    rating: z
      .object({ min: z.number().min(1).max(5), max: z.number().min(1).max(5) })
      .refine((v) => v.min <= v.max)
      .nullable(),
    readState: z.enum(["read", "unread"]).nullable(),
    hasFiles: z.boolean().nullable(),
    hasPdf: z.boolean().nullable(),
    hasAnnotations: z.boolean().nullable(),
  })
  .strict();
export const librarySearchSchema = z
  .object({
    libraryId: id,
    filters: libraryFiltersSchema,
    pageSize: z.number().int().min(1).max(100),
    maxPages: z.number().int().min(1).max(50),
    maxResults: z.number().int().min(1).max(10000),
  })
  .strict();
type ScanClient = Pick<ReadCubeClient, "scanPapers" | "discardSearch">;
export async function readCompleteLibrary(
  client: ScanClient,
  input: { libraryId: string; pageSize: number; maxPages: number },
) {
  const scan = await client.scanPapers({ ...input, cursor: null });
  if (!scan.complete) {
    client.discardSearch(scan.nextCursor);
    throw new ReadCubeError("library_scan_incomplete");
  }
  return scan;
}
type Paper = Awaited<ReturnType<ReadCubeClient["getPaper"]>>;
export function matchesLibraryFilters(paper: Paper, filters: z.infer<typeof libraryFiltersSchema>) {
  const known: Array<boolean | null> = [];
  for (const list of filters.listIds) known.push(paper.list_ids.includes(list));
  for (const tag of filters.tags) known.push(paper.user_data.tags == null ? null : paper.user_data.tags.includes(tag));
  if (filters.author !== null)
    known.push(
      paper.article.authors == null
        ? null
        : paper.article.authors.some((a) => a.toLowerCase().includes(filters.author!.toLowerCase())),
    );
  if (filters.year !== null) {
    const raw = paper.article.year;
    const year = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{4}$/.test(raw) ? Number(raw) : null;
    known.push(year === null || !Number.isInteger(year) ? null : year >= filters.year.min && year <= filters.year.max);
  }
  if (filters.journal !== null)
    known.push(
      paper.article.journal == null
        ? null
        : paper.article.journal.toLowerCase().includes(filters.journal.toLowerCase()),
    );
  if (filters.rating !== null)
    known.push(
      paper.user_data.rating == null
        ? null
        : paper.user_data.rating >= filters.rating.min && paper.user_data.rating <= filters.rating.max,
    );
  if (filters.readState !== null)
    known.push(paper.user_data.unread == null ? null : paper.user_data.unread === (filters.readState === "unread"));
  if (filters.hasFiles !== null) known.push(paper.files.length > 0 === filters.hasFiles);
  if (filters.hasPdf !== null) {
    const hasPdf = paper.files.some((f) => f.file_type?.toLowerCase() === "pdf");
    const unknownType = paper.files.some((f) => f.file_type == null);
    known.push(hasPdf ? filters.hasPdf : unknownType ? null : !filters.hasPdf);
  }
  if (filters.hasAnnotations !== null)
    known.push(
      paper.user_data.has_annotations == null ? null : paper.user_data.has_annotations === filters.hasAnnotations,
    );
  return known.includes(false) ? "excluded" : known.includes(null) ? "unknown" : "matched";
}

export async function searchLibrary(client: ScanClient, request: z.infer<typeof librarySearchSchema>) {
  const input = librarySearchSchema.parse(request);
  const scan = await client.scanPapers({
    libraryId: input.libraryId,
    pageSize: input.pageSize,
    maxPages: input.maxPages,
    cursor: null,
  });
  client.discardSearch(scan.nextCursor);
  const papers = scan.papers;
  const recheck = await client.scanPapers({
    libraryId: input.libraryId,
    pageSize: input.pageSize,
    maxPages: input.maxPages,
    cursor: null,
  });
  client.discardSearch(recheck.nextCursor);
  if (
    scan.complete !== recheck.complete ||
    scan.sourceTotal !== recheck.sourceTotal ||
    JSON.stringify([...papers].sort((a, b) => a.id.localeCompare(b.id))) !==
      JSON.stringify([...recheck.papers].sort((a, b) => a.id.localeCompare(b.id)))
  )
    throw new ReadCubeError("library_search_scope_changed");
  const unknownRecordIds = papers.filter((p) => matchesLibraryFilters(p, input.filters) === "unknown").map((p) => p.id);
  const matches = papers.filter((p) => matchesLibraryFilters(p, input.filters) === "matched");
  const complete = scan.complete && unknownRecordIds.length === 0 && matches.length <= input.maxResults;
  return {
    libraryId: input.libraryId,
    filters: input.filters,
    complete,
    scanComplete: scan.complete,
    inspectedRecords: papers.length,
    sourceTotal: scan.sourceTotal,
    unknownRecordIds,
    matchingCount: matches.length,
    resultsTruncated: matches.length > input.maxResults,
    results: matches.slice(0, input.maxResults).map((p) => ({
      id: p.id,
      libraryId: p.collection_id,
      article: p.article,
      identifiers: p.ext_ids,
      listIds: p.list_ids,
      tags: p.user_data.tags,
      rating: p.user_data.rating,
      unread: p.user_data.unread,
      hasAnnotations: p.user_data.has_annotations,
      files: p.files,
    })),
    observationTime: new Date().toISOString(),
    stability: "Two bounded full-record scans agree; not an atomic service snapshot",
    scope:
      "AND across supplied filters; all lists/tags required; author/journal case-insensitive substring; unknown metadata is not false. Page budgets apply to each scan. Partial scans cannot prove absence; rerun with a larger explicit budget.",
  };
}
