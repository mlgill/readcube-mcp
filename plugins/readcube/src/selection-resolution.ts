import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { normalizeDoi } from "./doi.js";
import { readCompleteLibrary } from "./library-search.js";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";
import { getSelectedPapers, selectionSnapshotSchema } from "./selection.js";
import { decodePaperTitleEntities } from "./paper-text.js";

export const resolveSelectionSchema = z
  .object({
    selection: selectionSnapshotSchema,
    pageSize: z.number().int().min(1).max(100),
    maxPages: z.number().int().min(1).max(50),
  })
  .strict();
type Input = z.infer<typeof resolveSelectionSchema>;
type Source = Pick<ReadCubeClient, "scanPapers" | "discardSearch" | "sessionGeneration">;
type Paper = Awaited<ReturnType<ReadCubeClient["getPaper"]>>;
type Entry = {
  rowIndex: number;
  status: "resolved" | "unresolved" | "ambiguous";
  paperId: string | null;
  candidateIds: string[];
  reason: string;
  matchedBy: "paperId" | "doi" | "title" | null;
};

const normalizeRenderedTitle = (value: string) =>
  value.normalize("NFC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();

// Decode text entities, not markup. Unsupported names stay literal rather than
// being guessed. This handles service titles such as Hitchhiker&#x0027;s.
export function normalizeSelectionTitle(value: string): string {
  return normalizeRenderedTitle(decodePaperTitleEntities(value));
}

export async function resolveSelectedPapers(source: Source, rawInput: Input) {
  const parsed = resolveSelectionSchema.safeParse(rawInput);
  if (!parsed.success) throw new ReadCubeError("invalid_selection_resolution_input");
  const input = parsed.data;
  const selection = getSelectedPapers(input.selection);
  if (!selection.complete) throw new ReadCubeError("selection_resolution_requires_complete_selection");
  const generation = source.sessionGeneration;
  const scan = async () => {
    const result = await readCompleteLibrary(source, {
      libraryId: input.selection.libraryId,
      pageSize: input.pageSize,
      maxPages: input.maxPages,
    });
    if (
      result.papers.some(
        (paper) => paper.collection_id !== input.selection.libraryId || typeof paper.deleted !== "boolean",
      ) ||
      new Set(result.papers.map((paper) => paper.id)).size !== result.papers.length
    )
      throw new ReadCubeError("selection_resolution_invalid_library_scan");
    return result;
  };
  const first = await scan();
  const second = await scan();
  const ordered = (papers: Paper[]) => [...papers].sort((a, b) => a.id.localeCompare(b.id));
  if (
    generation !== source.sessionGeneration ||
    first.sourceTotal !== second.sourceTotal ||
    !isDeepStrictEqual(ordered(first.papers), ordered(second.papers))
  )
    throw new ReadCubeError("selection_resolution_source_changed");
  const current = second.papers.filter((paper) => paper.deleted === false);
  const entries: Entry[] = [];
  const papers: Paper[] = [];
  const seen = new Set<string>();
  for (const [rowIndex, row] of input.selection.rows.entries()) {
    const doi = row.doi === null ? null : normalizeDoi(row.doi).normalized;
    if (row.doi !== null && doi === null) {
      entries.push({
        rowIndex,
        status: "unresolved",
        paperId: null,
        candidateIds: [],
        reason: "invalid_selected_doi",
        matchedBy: null,
      });
      continue;
    }
    const matchedBy = row.paperId !== null ? "paperId" : doi !== null ? "doi" : "title";
    // The browser already rendered entities. Decode only the service side,
    // once. Both representations are candidates: preferring raw matches would
    // conceal encoded records with the same rendered title.
    const title = normalizeRenderedTitle(row.title);
    const candidates = current.filter((paper) =>
      matchedBy === "paperId"
        ? paper.id === row.paperId
        : matchedBy === "doi"
          ? typeof paper.ext_ids.doi === "string" && normalizeDoi(paper.ext_ids.doi).normalized === doi
          : typeof paper.article.title === "string" &&
            (normalizeRenderedTitle(paper.article.title) === title ||
              normalizeSelectionTitle(paper.article.title) === title),
    );
    if (candidates.length !== 1) {
      entries.push({
        rowIndex,
        status: candidates.length ? "ambiguous" : "unresolved",
        paperId: null,
        candidateIds: candidates.map((paper) => paper.id),
        reason: candidates.length ? "multiple_current_records" : "no_current_record",
        matchedBy,
      });
      continue;
    }
    const paper = candidates[0]!;
    // Supplied identity evidence must agree. Missing service metadata cannot be
    // silently treated as agreement. Supplied authors must match in order, but
    // are not used to guess between ambiguous titles or same-DOI records.
    const evidenceAgrees =
      typeof paper.article.title === "string" &&
      (normalizeRenderedTitle(paper.article.title) === title ||
        normalizeSelectionTitle(paper.article.title) === title) &&
      (doi === null || (typeof paper.ext_ids.doi === "string" && normalizeDoi(paper.ext_ids.doi).normalized === doi)) &&
      (row.year === null || (paper.article.year != null && String(paper.article.year) === row.year)) &&
      (row.authors.length === 0 ||
        (Array.isArray(paper.article.authors) &&
          paper.article.authors.length === row.authors.length &&
          row.authors.every(
            (author, index) =>
              normalizeRenderedTitle(author) === normalizeRenderedTitle(paper.article.authors![index]!) ||
              normalizeRenderedTitle(author) === normalizeSelectionTitle(paper.article.authors![index]!),
          )));
    if (!evidenceAgrees || seen.has(paper.id)) {
      entries.push({
        rowIndex,
        status: "unresolved",
        paperId: null,
        candidateIds: [paper.id],
        reason: evidenceAgrees ? "duplicate_selected_reference" : "selected_metadata_conflicts_or_unverified",
        matchedBy,
      });
      continue;
    }
    seen.add(paper.id);
    papers.push(paper);
    entries.push({
      rowIndex,
      status: "resolved",
      paperId: paper.id,
      candidateIds: [paper.id],
      reason: "unique_current_record",
      matchedBy,
    });
  }
  return {
    source: input.selection.source,
    libraryId: input.selection.libraryId,
    selection,
    complete: entries.every((entry) => entry.status === "resolved"),
    entries,
    papers,
    paperIds: papers.map((paper) => paper.id),
    observationTime: second.observationTime,
    stability:
      "Two complete full-record scans agree; not an atomic service snapshot. Browser selection is the supplied observation, not a live re-read. No freshness interval is assumed.",
    scope:
      "Read-only identity resolution. Partial resolved records must not be used as the entire selection. Same-DOI records are not merged; ambiguous titles are not guessed. Revalidate selection and current record state before any downstream mutation.",
  };
}
