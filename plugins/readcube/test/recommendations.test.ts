import assert from "node:assert/strict";
import test from "node:test";
import { previewRecommendations, previewCurrentRecommendations, type CandidateObservation, type LibraryEvidence } from "../src/recommendations.js";

const evidence: LibraryEvidence = { libraryId: "library", complete: true,
  records: [{ id: "followed", ext_ids: { doi: "10.1000/trigger" }, list_ids: ["list"] }, { id: "saved1", ext_ids: { doi: "10.1000/saved" }, list_ids: [] }, { id: "saved2", ext_ids: { doi: "10.1000/SAVED" }, list_ids: [] }],
  interestList: { id: "list", name: "Explicit interests" }, observedAt: "2026-10-03T00:00:00Z" };
const observation: CandidateObservation = { candidateDoi: "10.1000/new", title: "Candidate", triggerDoi: "10.1000/trigger",
  relationship: "cites", reason: "Citation alert", source: { kind: "email", id: "message1", url: null, observedAt: "2026-10-03T00:00:00Z" } };

test("groups exact candidates while retaining every reason and keeping triggers separate", () => {
  const result = previewRecommendations([observation, { ...observation, candidateDoi: "https://doi.org/10.1000/NEW", reason: "RSS match", source: { ...observation.source, kind: "rss", id: "entry1" } }], evidence);
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0]!;
  assert.equal(candidate.doi, "10.1000/new");
  assert.equal(candidate.membership, "not_found_in_scope");
  assert.equal(candidate.observations.length, 2);
  assert.deepEqual(candidate.observations.map(o => o.reason), ["Citation alert", "RSS match"]);
  assert.deepEqual(candidate.observations[0]!.interestTriggerRecordIds, ["followed"]);
  assert.equal(candidate.observations[0]!.interestTriggerMatch, "matched");
});

test("retains separate unresolved records and never promotes a trigger to candidate", () => {
  const result = previewRecommendations([{ ...observation, candidateDoi: null }, { ...observation, candidateDoi: "invalid" }], evidence);
  assert.equal(result.candidates.length, 2);
  for (const candidate of result.candidates) {
    assert.equal(candidate.doi, null);
    assert.equal(candidate.membership, "unknown");
    assert.equal(candidate.observations[0]!.normalizedTriggerDoi, "10.1000/trigger");
  }
});

test("saved matches retain every distinct record and partial scans cannot prove absence", () => {
  const result = previewRecommendations([{ ...observation, candidateDoi: "10.1000/saved" }, { ...observation, triggerDoi: "10.1000/unseen" }], { ...evidence, complete: false });
  assert.deepEqual(result.candidates[0]!.matchingRecordIds, ["saved1", "saved2"]);
  assert.equal(result.candidates[0]!.membership, "saved");
  assert.equal(result.candidates[1]!.membership, "unknown");
  assert.equal(result.candidates[1]!.observations[0]!.interestTriggerMatch, "unknown");
});

test("preserves suffix punctuation, originals, conflicting titles and source observations", () => {
  const result = previewRecommendations([observation, { ...observation, title: "Different source title" }, { ...observation, candidateDoi: "10.1000/new." }], evidence);
  assert.equal(result.candidates.length, 2);
  assert.equal(result.candidates[0]!.observations[1]!.title, "Different source title");
  assert.deepEqual(result.candidates[0]!.observations[0]!.source, observation.source);
});

test("validates provenance and batch limits instead of silently filling fields", () => {
  assert.throws(() => previewRecommendations([], evidence));
  assert.throws(() => previewRecommendations(Array.from({ length: 501 }, () => observation), evidence));
  assert.throws(() => previewRecommendations([{ ...observation, source: { kind: "rss", id: "entry" } } as CandidateObservation], evidence));
  assert.throws(() => previewRecommendations([{ ...observation, source: { ...observation.source, observedAt: "yesterday" } }], evidence));
  assert.throws(() => previewRecommendations([{ ...observation, source: { ...observation.source, url: "file:///secret" } }], evidence));
  const copy = structuredClone(observation);
  previewRecommendations([copy], evidence);
  assert.deepEqual(copy, observation);
});

test("current preview requires an explicit existing interest list and complete current scan", async () => {
  let complete = false;
  let changed = false;
  let listReads = 0;
  let membershipChanged = false;
  let searchReads = 0;
  const discarded: Array<string | null> = [];
  const client = {
    async listLists() { listReads++; return [{ ...evidence.interestList, collection_id: "library", deleted: false,
      name: changed && listReads > 1 ? "Renamed list" : evidence.interestList.name, item_ids: [] }]; },
    async search() { searchReads++; return { papers: evidence.records.map(record => ({ ...record, libraryId: "library", abstract: undefined,
      list_ids: membershipChanged && searchReads > 1 ? [] : record.list_ids,
      fileCount: 0 })), complete, nextCursor: complete ? null : "00000000-0000-4000-8000-000000000000" as const, scannedTotal: 3, sourceTotal: 4,
      pagesScanned: 1, scope: { libraryId: "library", query: null, field: "title" as const }, matchSemantics: "list all active records",
      observationTime: evidence.observedAt }; },
    discardSearch(cursor: string | null) { discarded.push(cursor); },
  };
  const input = { libraryId: "library", interestListId: "list", candidates: [observation], pageSize: 100, maxPages: 50 };
  await assert.rejects(previewCurrentRecommendations(client, { ...input, interestListId: "absent" }), /interest_list_not_found/);
  await assert.rejects(previewCurrentRecommendations(client, input), /requires_complete_library_scan/);
  assert.deepEqual(discarded, ["00000000-0000-4000-8000-000000000000"]);
  complete = true;
  const preview = await previewCurrentRecommendations(client, input);
  assert.equal(preview.candidates[0]!.membership, "not_found_in_scope");
  assert.equal(preview.candidates[0]!.observations[0]!.interestTriggerMatch, "matched");
  changed = true; listReads = 0;
  await assert.rejects(previewCurrentRecommendations(client, input), /interest_list_changed/);
  changed = false; membershipChanged = true; searchReads = 0;
  await assert.rejects(previewCurrentRecommendations(client, input), /recommendation_library_changed/);
});
