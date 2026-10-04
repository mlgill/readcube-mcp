import test from "node:test";
import assert from "node:assert/strict";
import { libraryFiltersSchema, matchesLibraryFilters, readCompleteLibrary, searchLibrary } from "../src/library-search.js";
import { ReadCubeClient } from "../src/readcube.js";
type Paper = Awaited<ReturnType<ReadCubeClient["getPaper"]>>;
const empty = { listIds: [], tags: [], author: null, year: null, journal: null, rating: null,
  readState: null, hasFiles: null, hasPdf: null, hasAnnotations: null };
const paper: Paper = { id: "a", collection_id: "library", deleted: false,
  article: { title: "Synthetic title", authors: ["Ada Example"], year: "2024", journal: "Example Journal" },
  ext_ids: {}, list_ids: ["selected", "other"], user_data: { tags: ["model"], rating: 4, unread: false, has_annotations: true },
  files: [{ sha256: "a".repeat(64), size: 1, file_type: "pdf", type: "article" }] };
test("combined filters require all lists/tags and retain independent identity metadata", () => {
  const filters = libraryFiltersSchema.parse({ ...empty, listIds: ["selected"], tags: ["model"], author: "ADA",
    journal: "journal", year: { min: 2020, max: 2025 }, rating: { min: 3, max: 5 }, readState: "read",
    hasFiles: true, hasPdf: true, hasAnnotations: true });
  assert.equal(matchesLibraryFilters(paper, filters), "matched");
  assert.equal(matchesLibraryFilters(paper, { ...filters, listIds: ["selected", "absent"] }), "excluded");
  assert.equal(matchesLibraryFilters(paper, { ...filters, tags: ["model", "absent"] }), "excluded");
  assert.equal(matchesLibraryFilters(paper, { ...empty, hasPdf: false }), "excluded");
  assert.equal(matchesLibraryFilters({ ...paper, files: [] }, { ...empty, hasPdf: false }), "matched");
});
test("missing metadata is unknown, never unread=false or no-PDF evidence", () => {
  const missing = { ...paper, user_data: {}, files: [{ ...paper.files[0]!, file_type: null }], article: {} };
  for (const filter of [{ readState: "read" as const }, { rating: { min: 1, max: 5 } }, { tags: ["model"] },
    { year: { min: 2000, max: 2030 } }, { author: "Ada" }, { journal: "Journal" }, { hasAnnotations: false }, { hasPdf: false }]) {
    assert.equal(matchesLibraryFilters(missing, { ...empty, ...filter }), "unknown");
  }
  assert.equal(matchesLibraryFilters(missing, { ...empty, tags: ["x"], listIds: ["absent"] }), "excluded");
});
function client(records: Paper[], complete: boolean) {
  const discarded: Array<string | null> = [];
  let scans = 0;
  return { discarded,
    async scanPapers() { scans++; return { papers: records,
      complete, nextCursor: complete ? null : `00000000-0000-0000-0000-00000000000${scans}` as const, scannedTotal: records.length, sourceTotal: complete ? records.length : records.length + 1,
      pagesScanned: 1, scope: { libraryId: "library", query: null, field: "title" as const }, matchSemantics: "all", observationTime: "2026-10-01T00:00:00Z" }; },
    discardSearch(cursor: string | null) { discarded.push(cursor); } };
}
const input = { libraryId: "library", filters: empty, pageSize: 100, maxPages: 10, maxResults: 10 };
test("partial scans, unknown fields and result truncation are explicit", async () => {
  const partial = client([paper], false);
  const result = await searchLibrary(partial, input);
  assert.equal(result.complete, false); assert.equal(result.scanComplete, false);
  assert.deepEqual(partial.discarded, ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002"]);
  const complete = client([paper, { ...paper, id: "b" }], true);
  const truncated = await searchLibrary(complete, { ...input, maxResults: 1 });
  assert.equal(truncated.complete, false); assert.equal(truncated.resultsTruncated, true); assert.equal(truncated.matchingCount, 2);
  const unknown = await searchLibrary(client([{ ...paper, user_data: {} }], true), { ...input, filters: { ...empty, readState: "read" } });
  assert.deepEqual(unknown.unknownRecordIds, ["a"]); assert.equal(unknown.complete, false);
});
test("changed inspected records fail instead of producing unreliable filtered absence", async () => {
  const c = client([paper], true); let reads = 0; const scan = c.scanPapers;
  c.scanPapers = async () => ({ ...await scan(), papers: [{ ...paper, user_data: { ...paper.user_data, rating: ++reads === 1 ? 4 : 2 } }] });
  await assert.rejects(searchLibrary(c, input), /library_search_scope_changed/);
});
test("complete scan helper rejects and discards partial cursor", async () => {
  const c = client([paper], false);
  await assert.rejects(readCompleteLibrary(c, { libraryId: "library", pageSize: 100, maxPages: 10 }), /library_scan_incomplete/);
  assert.deepEqual(c.discarded, ["00000000-0000-0000-0000-000000000001"]);
});
test("complete empty scope is an evidence-backed zero result", async () => {
  const result = await searchLibrary(client([], true), input);
  assert.equal(result.complete, true); assert.deepEqual(result.results, []); assert.equal(result.matchingCount, 0);
});

test("full scanner shares pagination and strips ownership while summary cursors stay separate", async () => {
  const json = (body: unknown, cookie: boolean) => new Response(JSON.stringify(body), { headers: {
    "content-type": "application/json", ...(cookie ? { "set-cookie": "session=fixture; Domain=readcube.com; Path=/; Secure" } : {}) } });
  const client = new ReadCubeClient(async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith("/login")) return json({ user: { id: "fixture" }, auth_token: "fixture" }, true);
    if (u.pathname === "/collections") return json({ collections: [{ id: "library", name: null, shared: false, status: "active" }] }, false);
    return json({ status: "ok", items: [{ ...paper, id: u.searchParams.has("scroll_id") ? "b" : "a", owner_email: "private@example.invalid",
      custom_metadata: { label: "Synthetic" } }], total: 2, scroll_id: "next" }, false);
  }, async () => ({ email: "fixture@example.invalid", password: "fixture" }));
  await client.connect("fixture", "fixture");
  const first = await client.scanPapers({ libraryId: "library", pageSize: 1, maxPages: 1, cursor: null });
  assert.equal(first.complete, false); assert.equal(first.papers[0]!.user_data.rating, 4);
  assert.deepEqual(first.papers[0]!.custom_metadata, { label: "Synthetic" });
  assert.doesNotMatch(JSON.stringify(first), /private@example/);
  await assert.rejects(client.search({ libraryId: "library", pageSize: 1, maxPages: 1, cursor: first.nextCursor, query: null, field: "title" }), /cursor_projection_mismatch/);
  const second = await client.scanPapers({ libraryId: "library", pageSize: 1, maxPages: 1, cursor: first.nextCursor });
  assert.equal(second.complete, true); assert.equal(second.papers[0]!.id, "b");
});
