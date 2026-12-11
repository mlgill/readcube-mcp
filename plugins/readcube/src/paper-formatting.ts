import { z } from "zod";
import { normalizeDoi } from "./doi.js";
import { ReadCubeError } from "./readcube.js";
import { decodePaperTitleEntities } from "./paper-text.js";
export { decodePaperTitleEntities } from "./paper-text.js";

const identity = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const formatPaperLinksSchema = z
  .object({
    records: z.array(
      z
        .object({
          libraryId: identity,
          paperId: identity,
          title: z.string().nullable(),
          doi: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .superRefine((input, context) => {
    const seen = new Set<string>();
    input.records.forEach((record, index) => {
      const key = JSON.stringify([record.libraryId, record.paperId]);
      if (seen.has(key))
        context.addIssue({ code: "custom", path: ["records", index], message: "Duplicate library/paper identity" });
      seen.add(key);
    });
  });
export type FormatPaperLinksInput = z.infer<typeof formatPaperLinksSchema>;
export type PaperLinkProblem = {
  libraryId: string;
  paperId: string;
  field: "title" | "doi";
  severity: "warning" | "error";
  reason: string;
};

/** Keep DOI punctuation as identifier data, never URL query/fragment/path syntax. */
export function paperDoiUrl(doi: string): string {
  const separator = doi.indexOf("/");
  // WHATWG URLs normalize even percent-encoded dot-only segments. Encode the
  // separator too in this edge case so the segment retains its DOI prefix.
  if (/^\.{1,2}$/.test(doi.slice(separator + 1))) return `https://doi.org/${encodeURIComponent(doi)}`;
  const suffix = encodeURIComponent(doi.slice(separator + 1)).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `https://doi.org/${doi.slice(0, separator)}/${suffix}`;
}

/** Pure formatting of explicitly supplied records: no lookup, write, or send. */
export function formatPaperLinks(rawInput: FormatPaperLinksInput) {
  const parsed = formatPaperLinksSchema.safeParse(rawInput);
  if (!parsed.success) throw new ReadCubeError("invalid_paper_links_input");
  const input = parsed.data;
  const problems: PaperLinkProblem[] = [];
  const records = input.records.map((record) => {
    const issue = (field: PaperLinkProblem["field"], severity: PaperLinkProblem["severity"], reason: string) => {
      problems.push({ libraryId: record.libraryId, paperId: record.paperId, field, severity, reason });
    };
    let title: string | null = null;
    if (record.title !== null) {
      const decoded = decodePaperTitleEntities(record.title);
      if (decoded !== record.title) issue("title", "warning", "title_entities_decoded");
      const singleLine = decoded.replace(/[\p{C}\u2028\u2029]+/gu, " ");
      if (singleLine !== decoded) issue("title", "warning", "title_controls_normalized");
      const trimmed = singleLine.trim();
      if (trimmed !== singleLine) issue("title", "warning", "title_whitespace_trimmed");
      if (trimmed.length > 0) title = trimmed;
    }
    if (title === null) issue("title", "error", "missing_title");
    const missingDoi = record.doi === null || record.doi.trim() === "";
    const doi = record.doi === null ? null : normalizeDoi(record.doi).normalized;
    if (doi === null) issue("doi", "error", missingDoi ? "missing_doi" : "invalid_doi");
    else if (doi !== record.doi) issue("doi", "warning", "doi_normalized");
    const renderedTitle = title === null ? "[Missing title]" : title;
    const doiUrl = doi === null ? null : paperDoiUrl(doi);
    const doiLine = doiUrl === null ? (missingDoi ? "[Missing DOI]" : "[Invalid DOI]") : doiUrl;
    const content = `${renderedTitle}\n${doiLine}`;
    return { ...record, renderedTitle, normalizedDoi: doi, doiUrl, content };
  });
  return {
    content: records.map((record) => record.content).join("\n\n"),
    complete: !problems.some((problem) => problem.severity === "error"),
    problems,
    records,
    provenance: { source: "explicit-input-records" as const, metadataVerified: false, doiResolutionVerified: false },
    interpretation:
      "Plain-text formatting only. Complete means every supplied record has a title and syntactically valid DOI; it does not verify metadata, DOI resolution, selection completeness, or delivery. Consumers must escape this plain text for their own output context.",
  };
}
