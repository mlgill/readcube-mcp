import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { currentTextSnapshot, buildCurrentTextIndex, searchCurrentTextIndex, searchCurrentConceptIndex } from "../src/text-snapshot.js";
const hash = "a".repeat(64);
const input = { libraryId: "library", paperIds: ["paper"], localFiles: [{ paperId: "paper", sha256: hash, path: "/private/source.pdf" }] };
const paper = { id: "paper", collection_id: "library", deleted: false, article: { title: "Example" }, user_data: { notes: "Current note" }, files: [{ sha256: hash, size: 200, file_type: "pdf" }] };
test("fresh scoped snapshot reads twice, preserves missing local PDFs and never reads legacy storage", async () => {
  let calls = 0;
  const source = { sessionGeneration: 1, getPaper: async () => { calls++; return structuredClone(paper); } };
  const result = await currentTextSnapshot(source, input);
  assert.equal(calls, 2); assert.equal(result.snapshot.complete, true);
  assert.equal(result.snapshot.records[0]!.files[0]!.path, input.localFiles[0]!.path);
  const missing = await currentTextSnapshot(source, { ...input, localFiles: [] });
  assert.equal(missing.snapshot.records[0]!.files[0]!.path, null);
});
test("unknown notes/type remain incomplete and invalid bindings cannot become current evidence", async () => {
  const unknown = { ...paper, user_data: {}, files: [{ sha256: hash, size: 200 }] };
  const result = await currentTextSnapshot({ sessionGeneration: 1, getPaper: async () => unknown }, { ...input, localFiles: [] });
  assert.equal(result.snapshot.complete, false); assert.equal(result.problems.length, 2);
  await assert.rejects(currentTextSnapshot({ sessionGeneration: 1, getPaper: async () => unknown }, input), /local_binding_not_current_attached_pdf/);
  await assert.rejects(currentTextSnapshot({ sessionGeneration: 1, getPaper: async () => paper }, { ...input, localFiles: [input.localFiles[0]!, input.localFiles[0]!] }), /invalid_local_file_binding/);
});
test("source races, identity and session changes fail before publishing a snapshot", async () => {
  let calls = 0;
  await assert.rejects(currentTextSnapshot({ sessionGeneration: 1, getPaper: async () => ({ ...paper, user_data: { notes: String(calls++) } }) }, input), /snapshot_source_changed/);
  await assert.rejects(currentTextSnapshot({ sessionGeneration: 1, getPaper: async () => ({ ...paper, id: "other" }) }, input), /snapshot_record_identity_mismatch/);
  const source = { sessionGeneration: 1, getPaper: async () => { source.sessionGeneration++; return paper; } };
  await assert.rejects(currentTextSnapshot(source, input), /snapshot_session_changed/);
});
test("service-backed build and queries refresh actual note state rather than accepting caller snapshots", async t => {
  const root = await mkdtemp(join(tmpdir(), "readcube-current-index-")); t.after(() => rm(root, { recursive: true }));
  const record = { ...paper, files: [] };
  const source = { sessionGeneration: 1, getPaper: async () => structuredClone(record) };
  const scope = { ...input, localFiles: [] };
  const built = await buildCurrentTextIndex(source, { ...scope, destination: join(root, "generation"), pdftotextPath: process.execPath,
    maxFileBytes: 1000, maxPagesPerFile: 10, maxTextBytesPerFile: 1000 });
  const query = { ...scope, indexPath: built.path, query: "current note", mode: "phrase" as const,
    maxResults: 10, maxIndexBytes: 10000, maxVerifyFileBytes: 1000, maxPassageChars: 100 };
  assert.equal((await searchCurrentTextIndex(source, query)).results[0]!.kind, "notes");
  const { query: _query, mode: _mode, ...conceptQuery } = query;
  assert.equal((await searchCurrentConceptIndex(source, { ...conceptQuery, concepts: [{ label: "observations", alternatives: ["note", "annotation"] }] })).results.length, 1);
  record.user_data.notes = "Changed current source note";
  const stale = await searchCurrentTextIndex(source, query);
  assert.equal(stale.results.length, 0); assert.equal(stale.staleNotes, 1); assert.equal(stale.scopeComplete, false);
  await assert.rejects(buildCurrentTextIndex(source, { ...scope, destination: join(root, "generation"), pdftotextPath: process.execPath,
    maxFileBytes: 1000, maxPagesPerFile: 10, maxTextBytesPerFile: 1000 }), /EEXIST/);
});
