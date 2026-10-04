import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, stat, symlink, access } from "node:fs/promises";
import { constants } from "node:fs";
import { join, delimiter, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { buildTextIndex, searchTextIndex, searchConceptTextIndex, type textSnapshotSchema } from "../src/text-index.js";
import type { z } from "zod";
const hash = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
// Real extraction tests select an executable already on PATH, never install it.
let extractor: string | null = null;
if (process.env.PATH !== undefined) for (const directory of process.env.PATH.split(delimiter)) {
  if (!isAbsolute(directory)) continue;
  const candidate = join(directory, "pdftotext");
  try { await access(candidate, constants.X_OK); extractor = candidate; break; } catch { /* Continue explicit PATH discovery. */ }
}
const realExtraction = { skip: extractor === null ? "Installed pdftotext not found on PATH; real extraction coverage unavailable" : false };
async function fixture(t: { after(fn: () => Promise<void>): void }, pdftotextPath: string) {
  const root = await mkdtemp(join(tmpdir(), "readcube-index-test-"));
  t.after(() => rm(root, { recursive: true }));
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Synthetic geometric molecular learning");
  doc.addPage().drawText("Distinct second page phrase");
  const bytes = await doc.save(); const path = join(root, "source.pdf");
  await writeFile(path, bytes);
  const snapshot: z.infer<typeof textSnapshotSchema> = { libraryId: "library", observedAt: "2026-10-01T00:00:00Z", complete: true,
    records: [{ id: "record", title: "Fixture", notes: "Personal synthetic notes about graphs", files: [{ path, bytes: bytes.length, sha256: hash(bytes) }] }] };
  return { root, path, snapshot, request: { destination: join(root, "index"), snapshot, pdftotextPath,
    maxFileBytes: 1_000_000, maxPagesPerFile: 100, maxTextBytesPerFile: 1_000_000 } };
}
const query = (path: string, snapshot: z.infer<typeof textSnapshotSchema>, text: string) => ({ indexPath: path,
  currentSnapshot: snapshot, query: text, mode: "phrase" as const, maxResults: 10, maxIndexBytes: 1_000_000,
  maxVerifyFileBytes: 1_000_000, maxPassageChars: 200 });
test("indexes PDF physical pages and notes privately and returns phrase passages", realExtraction, async t => {
  const f = await fixture(t, extractor!); const built = await buildTextIndex(f.request);
  assert.equal(built.complete, true); assert.equal(built.passageCount, 3);
  assert.equal((await stat(join(f.root, "index"))).mode & 0o777, 0o700);
  assert.equal((await stat(built.path)).mode & 0o777, 0o600);
  const result = await searchTextIndex(query(built.path, f.snapshot, "second page phrase"));
  assert.equal(result.retrieval, "lexical_only"); assert.equal(result.results[0]!.page, 2);
  assert.match(result.results[0]!.passage, /Distinct second page phrase/);
  assert.equal((await searchTextIndex(query(built.path, f.snapshot, "synthetic notes"))).results[0]!.kind, "notes");
  assert.equal((await searchTextIndex({ ...query(built.path, f.snapshot, "learning geometric"), mode: "all_terms" })).results[0]!.page, 1);
  assert.equal((await searchTextIndex(query(built.path, f.snapshot, "deliberately absent"))).outcome, "not_found_in_complete_supplied_local_scope");
  await assert.rejects(buildTextIndex(f.request), /EEXIST/);
});
test("explicit conceptual expansions retain matched alternatives and do not infer semantic absence", realExtraction, async t => {
  const f = await fixture(t, extractor!); const built = await buildTextIndex(f.request);
  const { query: _query, mode: _mode, ...base } = query(built.path, f.snapshot, "unused");
  const result = await searchConceptTextIndex({ ...base, concepts: [
    { label: "chemical structures", alternatives: ["molecular", "chemical"] },
    { label: "representation methods", alternatives: ["learning", "representation"] },
  ] });
  assert.equal(result.retrieval, "lexical_only"); assert.equal(result.mode, "explicit_concept_expansion");
  assert.equal(result.results[0]!.page, 1);
  assert.deepEqual(result.results[0]!.matchedConcepts, [{ label: "chemical structures", alternatives: ["molecular"] }, { label: "representation methods", alternatives: ["learning"] }]);
  assert.match(result.expansionBoundary!, /not semantic/);
  assert.equal((await searchConceptTextIndex({ ...base, concepts: [{ label: "unrelated", alternatives: ["molecule"] }] })).results.length, 0);
  assert.equal((await searchConceptTextIndex({ ...base, concepts: [{ label: "page one", alternatives: ["molecular"] }, { label: "page two", alternatives: ["second page"] }] })).results.length, 0);
  const changed = { ...f.snapshot, records: [] };
  assert.equal((await searchConceptTextIndex({ ...base, currentSnapshot: changed, concepts: [{ label: "removed", alternatives: ["molecular"] }] })).results.length, 0);
});
test("unindexed files and page budgets differ from an empty complete index", realExtraction, async t => {
  const f = await fixture(t, extractor!);
  const limited = await buildTextIndex({ ...f.request, maxPagesPerFile: 1 });
  assert.equal(limited.complete, false); assert.equal(limited.coverage[0]!.reason, "page_budget_exhausted");
  assert.equal((await searchTextIndex(query(limited.path, f.snapshot, "second page"))).outcome, "not_found_in_index_scope_incomplete");
  const empty = { ...f.snapshot, records: [] };
  const built = await buildTextIndex({ ...f.request, snapshot: empty, destination: join(f.root, "empty") });
  assert.equal((await searchTextIndex(query(built.path, empty, "absent"))).outcome, "not_found_in_complete_supplied_local_scope");
});
test("changed notes, missing files and removed records suppress stale matches", realExtraction, async t => {
  const f = await fixture(t, extractor!); const built = await buildTextIndex(f.request);
  const changed = structuredClone(f.snapshot); changed.records[0]!.notes = "Changed notes";
  const notes = await searchTextIndex(query(built.path, changed, "synthetic notes"));
  assert.equal(notes.results.length, 0); assert.equal(notes.staleNotes, 1); assert.deepEqual(notes.unindexedNotesRecordIds, ["record"]);
  await writeFile(f.path, "changed bytes");
  const stale = await searchTextIndex(query(built.path, f.snapshot, "molecular"));
  assert.equal(stale.results.length, 0); assert.equal(stale.staleFiles[0]!.reason, "local_source_identity_changed");
  const removed = { ...f.snapshot, records: [] };
  const result = await searchTextIndex(query(built.path, removed, "synthetic"));
  assert.equal(result.results.length, 0); assert.equal(result.staleFiles[0]!.reason, "record_removed_from_current_scope");
  assert.deepEqual(result.removedRecordIds, ["record"]);
  const rebuilt = await buildTextIndex({ ...f.request, snapshot: removed, destination: join(f.root, "refreshed") });
  assert.equal(rebuilt.passageCount, 0); assert.equal(JSON.parse(await readFile(rebuilt.path, "utf8")).recordIds.length, 0);
});
test("changed attachment hashes and source identities cannot reuse stale passages", realExtraction, async t => {
  const f = await fixture(t, extractor!); const built = await buildTextIndex(f.request);
  const changed = structuredClone(f.snapshot); changed.records[0]!.files[0]!.sha256 = "a".repeat(64);
  const result = await searchTextIndex(query(built.path, changed, "molecular"));
  assert.equal(result.results.length, 0); assert.equal(result.staleFiles[0]!.reason, "file_removed_or_changed");
  assert.equal(result.unindexedFiles.length, 1);
  const bad = await buildTextIndex({ ...f.request, snapshot: changed, destination: join(f.root, "wrong-hash") });
  assert.equal(bad.coverage[0]!.reason, "source_file_identity_mismatch");
  await assert.rejects(searchTextIndex({ ...query(built.path, f.snapshot, "x"), maxIndexBytes: 1 }), /index_not_regular_or_over_budget/);
  await assert.rejects(searchTextIndex(query(built.path, { ...f.snapshot, libraryId: "other" }, "x")), /index_library_mismatch/);
});
test("symlink and malformed PDFs stay unindexed; index symlinks cannot be read", async t => {
  // These invalid-source cases fail before extraction; Node supplies an existing
  // explicit file path without requiring Poppler to be installed.
  const f = await fixture(t, process.execPath); const link = join(f.root, "linked.pdf"); await symlink(f.path, link);
  const source = structuredClone(f.snapshot); source.records[0]!.files[0]!.path = link;
  const built = await buildTextIndex({ ...f.request, snapshot: source });
  assert.equal(built.coverage[0]!.status, "unavailable");
  assert.equal(built.coverage[0]!.reason, "local_file_not_regular_or_over_budget");
  const indexLink = join(f.root, "linked-index.json"); await symlink(built.path, indexLink);
  await assert.rejects(searchTextIndex(query(indexLink, source, "notes")), /index_not_regular_or_over_budget/);
  const malformed = Buffer.from("%PDF-malformed"); await writeFile(f.path, malformed);
  source.records[0]!.files = [{ path: f.path, bytes: malformed.length, sha256: hash(malformed) }];
  const failed = await buildTextIndex({ ...f.request, snapshot: source, destination: join(f.root, "malformed") });
  assert.equal(failed.coverage[0]!.reason, "pdf_extraction_failed");
});
test("blank PDF reports missing text and unavailable OCR; expected unavailable source is explicit", realExtraction, async t => {
  const f = await fixture(t, extractor!); const pdf = await PDFDocument.create(); pdf.addPage(); const bytes = await pdf.save();
  await writeFile(f.path, bytes); f.snapshot.records[0]!.files[0] = { path: f.path, sha256: hash(bytes), bytes: bytes.length };
  const result = await buildTextIndex(f.request);
  assert.equal(result.complete, false); assert.equal(result.coverage[0]!.reason, "no_extractable_text_on_some_pages_ocr_unavailable");
  const missing = structuredClone(f.snapshot); missing.records[0]!.files[0]!.path = null;
  const next = await buildTextIndex({ ...f.request, snapshot: missing, destination: join(f.root, "missing") });
  assert.equal(next.coverage[0]!.reason, "local_pdf_not_supplied");
});
test("note-only generations, missing PDF coverage and validation run without an extractor", async t => {
  const f = await fixture(t, process.execPath);
  const notesOnly = structuredClone(f.snapshot); notesOnly.records[0]!.files = [];
  const built = await buildTextIndex({ ...f.request, snapshot: notesOnly });
  assert.equal((await searchTextIndex(query(built.path, notesOnly, "synthetic notes"))).results[0]!.kind, "notes");
  const changed = structuredClone(notesOnly); changed.records[0]!.notes = "New note";
  assert.equal((await searchTextIndex(query(built.path, changed, "synthetic notes"))).outcome, "not_found_in_index_scope_incomplete");
  const missing = structuredClone(f.snapshot); missing.records[0]!.files[0]!.path = null;
  const unavailable = await buildTextIndex({ ...f.request, snapshot: missing, destination: join(f.root, "unavailable") });
  assert.equal(unavailable.coverage[0]!.reason, "local_pdf_not_supplied");
  await assert.rejects(buildTextIndex({ ...f.request, destination: "relative" }), /absolute_path_required/);
  await assert.rejects(buildTextIndex({ ...f.request, snapshot: { ...f.snapshot, records: [...f.snapshot.records, ...f.snapshot.records] } }), /duplicate_record_ids/);
});
