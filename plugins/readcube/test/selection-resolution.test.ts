import assert from "node:assert/strict";
import test from "node:test";
import { resolveSelectedPapers, normalizeSelectionTitle } from "../src/selection-resolution.js";
import type { ReadCubeClient } from "../src/readcube.js";

const record = (id: string, title: string, doi: string | null = null) => ({ id, collection_id: "library", deleted: false,
  article: { title, authors: ["Author"], year: "2026" }, ext_ids: { doi }, user_data: {}, list_ids: [], files: [] });
const row = (title: string, paperId: string | null = null, doi: string | null = null) => ({ title, paperId, doi, authors: [] as string[], year: null });
const input = (rows: ReturnType<typeof row>[]) => ({ selection: {
  source: { kind: "browser-dom" as const, browserId: "chrome", tabId: "tab", url: "https://app.readcube.com/library/library", observedAt: "2026-10-07T12:00:00Z" },
  libraryId: "library", selectedCount: rows.length, rows }, pageSize: 100, maxPages: 50 });
function fixture(records = [record("one", "First"), record("two", "Second")]) {
  const state = { records, scans: 0, incomplete: false, discarded: [] as (string | null)[], change: null as null | (() => void) };
  const source = { sessionGeneration: 1, discardSearch(cursor: string | null) { state.discarded.push(cursor); },
    async scanPapers() {
      state.scans++; if (state.scans === 2) state.change?.();
      return { papers: structuredClone(state.records), complete: !state.incomplete, nextCursor: state.incomplete ? "cursor" : null,
        sourceTotal: state.records.length, observationTime: "2026-10-07T12:01:00Z", pagesScanned: 1, scannedTotal: state.records.length };
    } };
  return { state, mutableSource: source, source: source as unknown as Pick<ReadCubeClient, "scanPapers" | "discardSearch" | "sessionGeneration"> };
}

test("selection resolution preserves UI order and current raw records", async () => {
  const { source, state } = fixture();
  const result = await resolveSelectedPapers(source, input([row("Second"), row("First", "one")]));
  assert.equal(result.complete, true); assert.equal(state.scans, 2);
  assert.deepEqual(result.paperIds, ["two", "one"]);
  assert.deepEqual(result.papers[0], state.records[1]);
});
test("title matching decodes numeric/common HTML entities and normalizes whitespace", async () => {
  const { source } = fixture([record("one", "Hitchhiker&#x0027;s &amp; &#65;\u00a0guide")]);
  const result = await resolveSelectedPapers(source, input([row("Hitchhiker’s & A guide")]));
  assert.equal(result.complete, true);
  assert.equal(normalizeSelectionTitle("&#x110000; &unknown;"), "&#x110000; &unknown;");
});
test("DOI normalization resolves unique records but never merges same-DOI records", async () => {
  const { source, state } = fixture([record("one", "First", "10.123/a")]);
  assert.equal((await resolveSelectedPapers(source, input([row("First", null, "https://doi.org/10.123/A")]))).complete, true);
  state.records.push(record("two", "First", "10.123/a"));
  const result = await resolveSelectedPapers(source, input([row("First", null, "10.123/a")]));
  assert.equal(result.complete, false); assert.equal(result.entries[0]?.status, "ambiguous"); assert.deepEqual(result.paperIds, []);
  assert.equal((await resolveSelectedPapers(source, input([row("First", "one", "10.123/a"), row("First", "two", "10.123/a")]))).papers.length, 2);
});
test("same-title records stay ambiguous; missing/deleted records stay unresolved", async () => {
  const { source, state } = fixture([record("one", "Same"), record("two", "Same"), record("gone", "Gone")]);
  state.records[2]!.deleted = true;
  const result = await resolveSelectedPapers(source, input([row("Same"), row("Absent"), row("Gone", "gone")]));
  assert.deepEqual(result.entries.map(entry => entry.status), ["ambiguous", "unresolved", "unresolved"]);
});
test("invalid DOI and contradicting exact-ID metadata cannot fall back to title", async () => {
  const { source } = fixture();
  await assert.rejects(resolveSelectedPapers(source, input([row("First", null, "bad")])), /invalid_selection_resolution_input/);
  for (const selected of [row("Second", "one"), row("First", "one", "10.123/absent")]) {
    const result = await resolveSelectedPapers(source, input([selected]));
    assert.equal(result.complete, false); assert.deepEqual(result.paperIds, []);
  }
});
test("DOM entities stay literal and raw matches cannot conceal encoded candidates", async () => {
  const { source } = fixture([record("one", "A &amp; B"), record("two", "A &amp;amp; B")]);
  const literal = await resolveSelectedPapers(source, input([row("A &amp; B")]));
  assert.equal(literal.entries[0]?.status, "ambiguous");
  assert.deepEqual(literal.entries[0]?.candidateIds, ["one", "two"]);
  assert.deepEqual((await resolveSelectedPapers(source, input([row("A & B")]))).paperIds, ["one"]);
  const rawAndEncoded = fixture([record("one", "A & B"), record("two", "A &amp; B")]);
  const rendered = await resolveSelectedPapers(rawAndEncoded.source, input([row("A & B")]));
  assert.equal(rendered.complete, false); assert.equal(rendered.entries[0]?.status, "ambiguous");
  assert.deepEqual(rendered.entries[0]?.candidateIds, ["one", "two"]);
});
test("supplied authors require normalized ordered agreement and never disambiguate titles", async () => {
  const { source, state } = fixture();
  state.records[0]!.article.authors = ["Alice &amp; Bob", "Carol"];
  const selected = { ...row("First", "one"), authors: ["  Alice & Bob ", "Carol"] };
  assert.equal((await resolveSelectedPapers(source, input([selected]))).complete, true);
  for (const authors of [["Carol", "Alice & Bob"], ["Other"], ["Alice & Bob"]]) {
    const result = await resolveSelectedPapers(source, input([{ ...selected, authors }]));
    assert.equal(result.complete, false); assert.equal(result.entries[0]?.reason, "selected_metadata_conflicts_or_unverified");
  }
  state.records[0]!.article.authors = [];
  assert.equal((await resolveSelectedPapers(source, input([selected]))).complete, false);
  state.records.push(record("three", "First"));
  const ambiguous = await resolveSelectedPapers(source, input([{ ...row("First"), authors: ["Author"] }]));
  assert.equal(ambiguous.entries[0]?.status, "ambiguous");
});
test("repeated title-only selected references cannot duplicate a resolved record", async () => {
  const { source } = fixture();
  const result = await resolveSelectedPapers(source, input([row("First"), row("First")]));
  assert.equal(result.complete, false); assert.deepEqual(result.paperIds, ["one"]);
  assert.equal(result.entries[1]?.reason, "duplicate_selected_reference");
});
test("unknown or mismatched selection counts stop before any service reads", async () => {
  const { source, state } = fixture();
  for (const selectedCount of [null, 2]) {
    const request = input([row("First")]);
    await assert.rejects(resolveSelectedPapers(source, { ...request, selection: { ...request.selection, selectedCount } }), /selection_resolution_requires_complete_selection/);
  }
  assert.equal(state.scans, 0);
});
test("incomplete scans discard cursor and cannot resolve partial library", async () => {
  const { source, state } = fixture(); state.incomplete = true;
  await assert.rejects(resolveSelectedPapers(source, input([row("First")])), /library_scan_incomplete/);
  assert.deepEqual(state.discarded, ["cursor"]);
});
test("metadata drift and session generation changes fail closed", async () => {
  for (const mode of ["metadata", "session"] as const) {
    const { source, state, mutableSource } = fixture();
    state.change = () => { if (mode === "metadata") state.records[0]!.article.title = "Changed"; else mutableSource.sessionGeneration++; };
    await assert.rejects(resolveSelectedPapers(source, input([row("First")])), /selection_resolution_source_changed/);
  }
});
test("foreign library records and duplicate service IDs fail closed", async () => {
  for (const mode of ["foreign", "duplicate"] as const) {
    const { source, state } = fixture();
    if (mode === "foreign") state.records[0]!.collection_id = "other"; else state.records.push(state.records[0]!);
    await assert.rejects(resolveSelectedPapers(source, input([row("First")])), /selection_resolution_invalid_library_scan/);
  }
});
