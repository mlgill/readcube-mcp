import { z } from "zod";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PDFDocument } from "pdf-lib";
const execute = promisify(execFile);
const absolute = z.string().refine(isAbsolute, "absolute_path_required");
const sha = z.string().regex(/^[a-f0-9]{64}$/i);
const recordSchema = z.object({ id: z.string().min(1), title: z.string().nullable(), notes: z.string().nullable(),
  files: z.array(z.object({ sha256: sha, bytes: z.number().int().positive(), path: absolute.nullable() }).strict()) }).strict();
export const textSnapshotSchema = z.object({ libraryId: z.string().min(1), observedAt: z.iso.datetime({ offset: true }),
  complete: z.boolean(), records: z.array(recordSchema) }).strict().superRefine((v, ctx) => {
    if (new Set(v.records.map(r => r.id)).size !== v.records.length) ctx.addIssue({ code: "custom", message: "duplicate_record_ids" });
    for (const record of v.records) if (new Set(record.files.map(f => f.sha256.toLowerCase())).size !== record.files.length) ctx.addIssue({ code: "custom", message: "duplicate_file_hashes" });
  });
export const buildTextIndexSchema = z.object({ destination: absolute, snapshot: textSnapshotSchema,
  pdftotextPath: absolute, maxFileBytes: z.number().int().positive(), maxPagesPerFile: z.number().int().positive(),
  maxTextBytesPerFile: z.number().int().positive() }).strict();
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const passageSchema = z.object({ recordId: z.string(), title: z.string().nullable(),
  fileSha256: sha.nullable(), page: z.number().int().positive().nullable(),
  kind: z.enum(["pdf", "notes"]), text: z.string(), notesSha256: sha.nullable() }).strict();
const coverageSchema = z.object({ recordId: z.string(), fileSha256: sha, path: absolute.nullable(),
  status: z.enum(["indexed", "partial", "unavailable"]), pageCount: z.number().int().nonnegative(),
  indexedPages: z.number().int().nonnegative(), reason: z.string().nullable() }).strict();
const indexSchema = z.object({ format: z.literal(1), libraryId: z.string(), createdAt: z.iso.datetime(),
  sourceObservedAt: z.iso.datetime({ offset: true }), sourceComplete: z.boolean(),
  recordIds: z.array(z.string()), passages: z.array(passageSchema), coverage: z.array(coverageSchema),
  limitations: z.string() }).strict();

/** Each refresh publishes a new private generation. Supplied current scope is
 * authoritative only to the extent stated by the caller; no network access. */
export async function buildTextIndex(request: z.infer<typeof buildTextIndexSchema>) {
  const input = buildTextIndexSchema.parse(request);
  // An explicitly selected installed executable; never download dependencies.
  const binary = await lstat(input.pdftotextPath);
  if (!binary.isFile() && !binary.isSymbolicLink()) throw new Error("pdftotext_unavailable");
  const passages: z.infer<typeof passageSchema>[] = [], coverage: z.infer<typeof coverageSchema>[] = [];
  for (const record of input.snapshot.records) {
    if (record.notes !== null && record.notes.length > 0) passages.push({ recordId: record.id, title: record.title,
      fileSha256: null, page: null, kind: "notes", text: record.notes, notesSha256: digest(record.notes) });
    for (const file of record.files) {
      const entry: z.infer<typeof coverageSchema> = { recordId: record.id, fileSha256: file.sha256.toLowerCase(),
        path: file.path, status: "unavailable", pageCount: 0, indexedPages: 0, reason: null };
      coverage.push(entry);
      if (file.path === null) { entry.reason = "local_pdf_not_supplied"; continue; }
      try {
        const info = await lstat(file.path);
        if (!info.isFile() || info.size > input.maxFileBytes) throw new Error("local_file_not_regular_or_over_budget");
        const bytes = await readFile(file.path);
        if (bytes.length !== file.bytes || digest(bytes) !== entry.fileSha256) throw new Error("source_file_identity_mismatch");
        const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
        entry.pageCount = pdf.getPageCount();
        const { stdout } = await execute(input.pdftotextPath, ["-enc", "UTF-8", "-f", "1", "-l", String(input.maxPagesPerFile), file.path, "-"],
          { maxBuffer: input.maxTextBytesPerFile, encoding: "utf8" });
        const after = await readFile(file.path);
        if (digest(after) !== entry.fileSha256) throw new Error("source_file_changed_during_extraction");
        const pages = stdout.split("\f");
        if (pages.at(-1)?.trim() === "") pages.pop();
        const expectedPages = Math.min(entry.pageCount, input.maxPagesPerFile);
        if (pages.length !== expectedPages) throw new Error("extracted_page_count_mismatch");
        pages.forEach((text, index) => {
          if (text.trim().length === 0) return;
          entry.indexedPages++;
          passages.push({ recordId: record.id, title: record.title, fileSha256: entry.fileSha256, page: index + 1,
            kind: "pdf", text: text.trim(), notesSha256: null });
        });
        entry.status = entry.indexedPages === entry.pageCount ? "indexed" : "partial";
        entry.reason = entry.pageCount > input.maxPagesPerFile ? "page_budget_exhausted" : entry.indexedPages < entry.pageCount ? "no_extractable_text_on_some_pages_ocr_unavailable" : null;
      } catch (error) {
        const known = ["local_file_not_regular_or_over_budget", "source_file_identity_mismatch", "source_file_changed_during_extraction", "extracted_page_count_mismatch"];
        entry.reason = error instanceof Error && known.includes(error.message) ? error.message : "pdf_extraction_failed";
        entry.status = "unavailable";
        // Do not retain passages from a failed source.
        for (let i = passages.length - 1; i >= 0; i--) if (passages[i]!.recordId === record.id && passages[i]!.fileSha256 === entry.fileSha256) passages.splice(i, 1);
        entry.indexedPages = 0;
      }
    }
  }
  const index = indexSchema.parse({ format: 1, libraryId: input.snapshot.libraryId, createdAt: new Date().toISOString(),
    sourceObservedAt: input.snapshot.observedAt, sourceComplete: input.snapshot.complete,
    recordIds: input.snapshot.records.map(r => r.id), passages, coverage,
    limitations: "Local lexical PDF/record-note index only. One-based physical PDF pages. No OCR, semantic embeddings, external model, downloads, or ReadCube writes. Snapshot is caller-supplied, not independently current-library verified." });
  // Never overwrite an earlier index or create a caller's missing parents.
  await mkdir(input.destination, { mode: 0o700 });
  const path = join(input.destination, "index.json");
  await writeFile(path, JSON.stringify(index), { flag: "wx", mode: 0o600 });
  return { path, indexedRecords: index.recordIds.length, passageCount: passages.length, coverage,
    complete: index.sourceComplete && coverage.every(c => c.status === "indexed"),
    sourceObservedAt: index.sourceObservedAt, limitations: index.limitations,
    refresh: "Publish a new generation from the full current snapshot; absent records/files/notes are omitted. Earlier generations are retained, not overwritten or deleted." };
}

export const searchTextIndexSchema = z.object({ indexPath: absolute, currentSnapshot: textSnapshotSchema,
  query: z.string().trim().min(1), mode: z.enum(["phrase", "all_terms"]), maxResults: z.number().int().positive(),
  maxIndexBytes: z.number().int().positive(), maxVerifyFileBytes: z.number().int().positive(),
  maxPassageChars: z.number().int().min(100) }).strict();
export async function searchTextIndex(request: z.infer<typeof searchTextIndexSchema>) {
  const input = searchTextIndexSchema.parse(request);
  const info = await lstat(input.indexPath);
  if (!info.isFile() || info.size > input.maxIndexBytes) throw new Error("index_not_regular_or_over_budget");
  const saved = await readFile(input.indexPath);
  if (saved.length > input.maxIndexBytes) throw new Error("index_not_regular_or_over_budget");
  const index = indexSchema.parse(JSON.parse(saved.toString("utf8")));
  if (index.libraryId !== input.currentSnapshot.libraryId) throw new Error("index_library_mismatch");
  const records = new Map(input.currentSnapshot.records.map(r => [r.id, r]));
  const usable = new Set<string>(), stale: Array<{ recordId: string; fileSha256: string; reason: string }> = [];
  for (const file of index.coverage) {
    const record = records.get(file.recordId);
    const current = record?.files.find(f => f.sha256.toLowerCase() === file.fileSha256);
    let reason: string | null = null;
    if (!record) reason = input.currentSnapshot.complete ? "record_removed_from_current_scope" : "record_not_in_partial_current_scope";
    else if (!current) reason = "file_removed_or_changed";
    else if (!file.path || current.path !== file.path) reason = "local_source_unavailable_or_changed";
    else try {
      const stat = await lstat(file.path);
      if (!stat.isFile() || stat.size > input.maxVerifyFileBytes || stat.size !== current.bytes || digest(await readFile(file.path)) !== file.fileSha256) reason = "local_source_identity_changed";
    } catch { reason = "local_source_unavailable"; }
    if (reason) stale.push({ recordId: file.recordId, fileSha256: file.fileSha256, reason });
    else usable.add(`${file.recordId}:${file.fileSha256}`);
  }
  const terms = input.query.toLowerCase().split(/\s+/);
  const matches: Array<Omit<z.infer<typeof passageSchema>, "text"> & { passage: string }> = [];
  let staleNotes = 0;
  for (const passage of index.passages) {
    const current = records.get(passage.recordId);
    if (!current) continue;
    if (passage.kind === "pdf" && !usable.has(`${passage.recordId}:${passage.fileSha256}`)) continue;
    if (passage.kind === "notes" && (current.notes === null || digest(current.notes) !== passage.notesSha256)) { staleNotes++; continue; }
    const searchable = passage.text.toLowerCase().replace(/\s+/g, " ");
    const query = input.query.toLowerCase().replace(/\s+/g, " ");
    if (!(input.mode === "phrase" ? searchable.includes(query) : terms.every(term => searchable.includes(term)))) continue;
    const start = Math.max(0, searchable.indexOf(input.mode === "phrase" ? query : terms[0]!) - Math.min(100, Math.floor(input.maxPassageChars / 3)));
    const { text: _, ...metadata } = passage;
    matches.push({ ...metadata, title: current.title, passage: passage.text.replace(/\s+/g, " ").slice(start, start + input.maxPassageChars) });
  }
  const unindexed = input.currentSnapshot.records.flatMap(record => record.files.filter(file => !usable.has(`${record.id}:${file.sha256.toLowerCase()}`)
    || index.coverage.find(c => c.recordId === record.id && c.fileSha256 === file.sha256.toLowerCase())?.status !== "indexed").map(file => ({ recordId: record.id, fileSha256: file.sha256 })));
  const missingNotes = input.currentSnapshot.records.filter(r => r.notes !== null && r.notes.length > 0 && !index.passages.some(p => p.recordId === r.id && p.kind === "notes" && p.notesSha256 === digest(r.notes!))).map(r => r.id);
  const complete = input.currentSnapshot.complete && unindexed.length === 0 && missingNotes.length === 0;
  return { libraryId: index.libraryId, sourceObservedAt: index.sourceObservedAt, currentObservedAt: input.currentSnapshot.observedAt,
    retrieval: "lexical_only", mode: input.mode, scopeComplete: complete, matchingPassages: matches.length,
    resultsTruncated: matches.length > input.maxResults, results: matches.slice(0, input.maxResults), staleFiles: stale,
    removedRecordIds: input.currentSnapshot.complete ? index.recordIds.filter(id => !records.has(id)) : [],
    staleNotes, unindexedFiles: unindexed, unindexedNotesRecordIds: missingNotes,
    outcome: matches.length > 0 ? "found" : complete ? "not_found_in_complete_supplied_local_scope" : "not_found_in_index_scope_incomplete",
    limitations: index.limitations };
}
