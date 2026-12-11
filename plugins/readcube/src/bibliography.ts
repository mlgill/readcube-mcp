import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdir, writeFile, lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { ReadCubeError, type ReadCubeClient } from "./readcube.js";
import { normalizeDoi } from "./doi.js";
import { readCompleteLibrary } from "./library-search.js";

export const bibliographyInputSchema = z
  .object({
    libraryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    listId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    format: z.enum(["bibtex", "ris", "csl-json", "paper-list"]),
    destinationDirectory: z.string().min(1),
    pageSize: z.number().int().min(1).max(100),
    maxPages: z.number().int().min(1).max(50),
  })
  .strict();
export type BibliographyInput = z.infer<typeof bibliographyInputSchema>;
type Paper = Awaited<ReturnType<ReadCubeClient["getPaper"]>>;
type Source = Pick<ReadCubeClient, "listLists" | "scanPapers" | "discardSearch" | "sessionGeneration">;
type Problem = { paperId: string; field: string; reason: string };

// Citation data is plain text, never executable BibTeX/RIS structure. Original
// projected data remains in the manifest; normalization is reported per field.
function clean(value: unknown, paperId: string, field: string, problems: Problem[]): string | null {
  if (value === undefined || value === null || value === "") {
    problems.push({ paperId, field, reason: "missing" });
    return null;
  }
  const original = String(value);
  const text = original.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
  if (text !== original) problems.push({ paperId, field, reason: "controls_normalized_in_citation_output" });
  return text;
}
const bibEscape = (text: string) =>
  text.replace(
    /[\\{}%&#_$^~]/g,
    (character) =>
      ({
        "\\": "\\textbackslash{}",
        "{": "\\{",
        "}": "\\}",
        "%": "\\%",
        "&": "\\&",
        "#": "\\#",
        _: "\\_",
        $: "\\$",
        "^": "\\textasciicircum{}",
        "~": "\\textasciitilde{}",
      })[character]!,
  );
const citationKey = (paperId: string) => `readcube_${Buffer.from(paperId, "utf8").toString("hex")}`;

export function renderBibliography(papers: Paper[], format: BibliographyInput["format"]) {
  if (
    !new Set(["bibtex", "ris", "csl-json", "paper-list"]).has(format) ||
    new Set(papers.map((paper) => paper.id)).size !== papers.length
  )
    throw new ReadCubeError("invalid_bibliography_records");
  const problems: Problem[] = [];
  const records = papers.map((paper) => {
    const value = (field: string, raw: unknown) => clean(raw, paper.id, field, problems);
    const authors = Array.isArray(paper.article.authors)
      ? paper.article.authors
          .map((author) => value("authors", author))
          .filter((author): author is string => author !== null)
      : [];
    if (!authors.length) problems.push({ paperId: paper.id, field: "authors", reason: "missing" });
    const yearText = value("year", paper.article.year);
    const year = yearText !== null && /^\d{4}$/.test(yearText) ? yearText : null;
    if (yearText !== null && year === null)
      problems.push({ paperId: paper.id, field: "year", reason: "unsupported_date_preserved_in_manifest" });
    const rawDoi = value("doi", paper.ext_ids.doi);
    const doi = typeof paper.ext_ids.doi === "string" && rawDoi !== null ? normalizeDoi(rawDoi).normalized : null;
    if (rawDoi !== null && doi === null)
      problems.push({ paperId: paper.id, field: "doi", reason: "invalid_doi_syntax_preserved_in_manifest" });
    else if (doi !== null && doi !== rawDoi)
      problems.push({ paperId: paper.id, field: "doi", reason: "doi_normalized_in_citation_output" });
    return {
      paperId: paper.id,
      key: citationKey(paper.id),
      authors,
      year,
      title: value("title", paper.article.title),
      journal: value("journal", paper.article.journal),
      doi,
      volume: value("volume", paper.article.volume),
      issue: value("issue", paper.article.issue),
      pages: value("pagination", paper.article.pagination),
    };
  });
  let content: string;
  if (format === "csl-json") {
    content =
      JSON.stringify(
        records.map((record) => ({
          id: record.key,
          type: "article",
          "readcube-record-id": record.paperId,
          ...(record.title === null ? {} : { title: record.title }),
          ...(record.journal === null ? {} : { "container-title": record.journal }),
          ...(record.doi === null ? {} : { DOI: record.doi }),
          ...(record.year === null ? {} : { issued: { "date-parts": [[Number(record.year)]] } }),
          ...(record.authors.length ? { author: record.authors.map((literal) => ({ literal })) } : {}),
          ...(record.volume === null ? {} : { volume: record.volume }),
          ...(record.issue === null ? {} : { issue: record.issue }),
          ...(record.pages === null ? {} : { page: record.pages }),
        })),
        null,
        2,
      ) + "\n";
  } else if (format === "bibtex") {
    content =
      records
        .map((record) => {
          const fields = [
            ["title", record.title],
            ["journal", record.journal],
            ["year", record.year],
            ["doi", record.doi],
            ["volume", record.volume],
            ["number", record.issue],
            ["pages", record.pages],
          ]
            .filter((entry): entry is [string, string] => entry[1] !== null)
            .map(([field, value]) => `  ${field} = {${bibEscape(value)}}`);
          if (record.authors.length)
            fields.push(`  author = {${record.authors.map((author) => `{${bibEscape(author)}}`).join(" and ")}}`);
          return `@misc{${record.key},\n${fields.join(",\n")}\n}`;
        })
        .join("\n\n") + "\n";
  } else if (format === "ris") {
    const pagination = (record: (typeof records)[number]) => {
      if (record.pages === null) return [];
      const match = /^([A-Za-z]?\d+)(?:[-–]([A-Za-z]?\d+))?$/.exec(record.pages);
      if (!match) {
        problems.push({
          paperId: record.paperId,
          field: "pagination",
          reason: "unsupported_ris_pagination_preserved_in_manifest",
        });
        return [];
      }
      return [`SP  - ${match[1]}`, ...(match[2] === undefined ? [] : [`EP  - ${match[2]}`])];
    };
    content =
      records
        .map((record) =>
          [
            "TY  - GEN",
            `ID  - ${record.key}`,
            ...record.authors.map((author) => `AU  - ${author}`),
            ...[
              ["TI", record.title],
              ["JO", record.journal],
              ["PY", record.year],
              ["DO", record.doi],
              ["VL", record.volume],
              ["IS", record.issue],
            ]
              .filter((entry): entry is [string, string] => entry[1] !== null)
              .map(([field, value]) => `${field}  - ${value}`),
            ...pagination(record),
            "ER  - ",
          ].join("\n"),
        )
        .join("\n\n") + "\n";
  } else {
    content =
      records
        .map((record) =>
          [
            `Record: ${record.paperId}`,
            `Title: ${record.title ?? "[missing]"}`,
            `Authors: ${record.authors.length ? record.authors.join("; ") : "[missing]"}`,
            `Year: ${record.year ?? "[missing or unsupported]"}`,
            `Journal: ${record.journal ?? "[missing]"}`,
            `DOI: ${record.doi ?? "[missing]"}`,
          ].join("\n"),
        )
        .join("\n\n") + "\n";
  }
  return {
    content,
    problems,
    citationKeys: records.map((record) => ({ paperId: record.paperId, key: record.key })),
    interpretation:
      "Projected bibliography only. Generic publication type and literal author names avoid inventing source metadata; missing fields and normalization are reported.",
  };
}

export async function verifyBibliographyPublication(
  directory: string,
  filename: string,
  content: string,
  manifestText: string,
) {
  const [saved, manifest] = await Promise.all([
    readFile(join(directory, filename)),
    readFile(join(directory, "manifest.json")),
  ]);
  if (!saved.equals(Buffer.from(content)) || !manifest.equals(Buffer.from(manifestText)))
    throw new ReadCubeError("bibliography_publication_mismatch");
  return { sha256: createHash("sha256").update(saved).digest("hex"), bytes: saved.length };
}

export async function exportListBibliography(source: Source, rawInput: BibliographyInput) {
  const parsed = bibliographyInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new ReadCubeError("invalid_bibliography_input");
  const input = parsed.data;
  if (!isAbsolute(input.destinationDirectory) || !(await lstat(dirname(input.destinationDirectory))).isDirectory())
    throw new ReadCubeError("invalid_export_destination");
  const generation = source.sessionGeneration;
  const list = (await source.listLists(input.libraryId)).find(
    (list) => list.id === input.listId && list.collection_id === input.libraryId && !list.deleted,
  );
  if (!list) throw new ReadCubeError("bibliography_list_not_found");
  const scan = async () => {
    try {
      return await readCompleteLibrary(source, {
        libraryId: input.libraryId,
        pageSize: input.pageSize,
        maxPages: input.maxPages,
      });
    } catch (error) {
      if (error instanceof ReadCubeError && error.code === "library_scan_incomplete")
        throw new ReadCubeError("bibliography_requires_complete_library_scan");
      throw error;
    }
  };
  const first = await scan();
  const second = await scan();
  const members = (records: Paper[]) =>
    records.filter((paper) => paper.list_ids.includes(input.listId)).sort((a, b) => a.id.localeCompare(b.id));
  const firstMembers = members(first.papers);
  const papers = members(second.papers);
  const signature = (papers: typeof first.papers) =>
    papers
      .map((paper) => ({
        id: paper.id,
        member: paper.list_ids.includes(input.listId),
        ...(paper.list_ids.includes(input.listId) ? { title: paper.article.title, ext_ids: paper.ext_ids } : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  const bibliographic = (records: Paper[]) =>
    records.map((paper) => ({
      id: paper.id,
      article: paper.article,
      ext_ids: paper.ext_ids,
      custom_metadata: paper.custom_metadata,
    }));
  if (
    !isDeepStrictEqual(signature(first.papers), signature(second.papers)) ||
    !isDeepStrictEqual(bibliographic(firstMembers), bibliographic(papers))
  )
    throw new ReadCubeError("bibliography_source_changed");
  const current = (await source.listLists(input.libraryId)).find((list) => list.id === input.listId);
  const { item_ids: _ignored, ...metadata } = list;
  const { item_ids: _ignoredAfter, ...afterMetadata } = current ?? {};
  if (generation !== source.sessionGeneration || !isDeepStrictEqual(metadata, afterMetadata))
    throw new ReadCubeError("bibliography_source_changed");
  const rendered = renderBibliography(papers, input.format);
  const filename = {
    bibtex: "bibliography.bib",
    ris: "bibliography.ris",
    "csl-json": "bibliography.csl.json",
    "paper-list": "papers.txt",
  }[input.format];
  const sha256 = createHash("sha256").update(rendered.content).digest("hex");
  const manifest = {
    libraryId: input.libraryId,
    list: metadata,
    complete: true,
    observationTime: second.observationTime,
    libraryRecordCount: second.papers.length,
    memberCount: papers.length,
    exportedCount: papers.length,
    format: input.format,
    file: { name: filename, sha256, bytes: Buffer.byteLength(rendered.content) },
    ...rendered,
    content: undefined,
    records: papers.map((paper) => ({
      id: paper.id,
      article: paper.article,
      ext_ids: paper.ext_ids,
      custom_metadata: paper.custom_metadata,
    })),
  };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  await mkdir(input.destinationDirectory, { mode: 0o700 }); // Exclusive new directory, never overwrite.
  try {
    await writeFile(join(input.destinationDirectory, filename), rendered.content, { flag: "wx", mode: 0o600 });
    await writeFile(join(input.destinationDirectory, "manifest.json"), manifestText, { flag: "wx", mode: 0o600 });
    await verifyBibliographyPublication(input.destinationDirectory, filename, rendered.content, manifestText);
  } catch {
    return {
      status: "partial" as const,
      directory: input.destinationDirectory,
      complete: false,
      reason: "bibliography_local_write_failed",
      recovery: "Preserve the partial directory; retry only into a new directory. No ReadCube changes occurred.",
    };
  }
  return {
    status: "complete" as const,
    directory: input.destinationDirectory,
    libraryId: manifest.libraryId,
    list: manifest.list,
    complete: true,
    observationTime: manifest.observationTime,
    libraryRecordCount: manifest.libraryRecordCount,
    memberCount: manifest.memberCount,
    exportedCount: manifest.exportedCount,
    format: manifest.format,
    file: manifest.file,
    manifest: {
      name: "manifest.json",
      bytes: Buffer.byteLength(manifestText),
      sha256: createHash("sha256").update(manifestText).digest("hex"),
    },
    problemCount: rendered.problems.length,
    citationKeyCount: rendered.citationKeys.length,
    interpretation: rendered.interpretation,
    scope:
      "The private manifest contains exact member IDs, original projected metadata and per-field problems; the tool receipt returns counts and verified file hashes, not the entire library content.",
  };
}
