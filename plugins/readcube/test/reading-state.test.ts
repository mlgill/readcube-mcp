import assert from "node:assert/strict";
import test from "node:test";
import { ReadingPlans, type ReadingSource, type ReadingSnapshot } from "../src/reading-state.js";
import { ReadCubeError } from "../src/readcube.js";

function fixture(mode: "ok" | "lost" | "damage" | "conflict" | "read-fails") {
  const snapshot: ReadingSnapshot = { paper: { id: "paper", collection_id: "lib", deleted: false,
    article: { title: "Preserve", secretUnknown: { nested: true } }, ext_ids: {}, custom_metadata: { custom: "keep" },
    user_data: { unread: true, notes: null, modified: "before", unknown: "keep", last_read: null, last_read_total: null, view_count: null, view_count_total: 0 },
    files: [{ sha256: "a".repeat(64), file_type: "pdf", pages: 1 }], primary_file_hash: "a".repeat(64), list_ids: [] },
    annotations: [{ id: "annotation", item_id: "lib:paper", type: "highlight", note: "Original", has_note: true, sha256: "a".repeat(64), rects: [[1, 2, 3, 4]], unknown: "keep" },
      { id: "deleted", item_id: "lib:paper", type: "note", deleted: true, note: "tombstone" }] };
  const state = { snapshot, writes: 0, generation: 1, reads: 0 };
  const finish = () => {
    if (mode === "damage") (snapshot.paper.article as Record<string, unknown>).secretUnknown = false;
    if (mode === "lost") throw new Error("PRIVATE_CONTENT");
    if (mode === "conflict") throw new ReadCubeError("reading_response_identity_mismatch");
  };
  const source: ReadingSource = {
    get sessionGeneration() { return state.generation; },
    async getReadingSnapshot() { state.reads++; if (mode === "read-fails" && state.writes) throw new Error("PRIVATE_READ"); return structuredClone(snapshot); },
    async setReadingState(_lib, _paper, unread) { state.writes++; const user = snapshot.paper.user_data as Record<string, unknown>; Object.assign(user, { unread, modified: "2026-10-04T12:00:00Z", last_read: unread ? null : "2026-10-04T12:00:00Z", last_read_total: unread ? null : "2026-10-04T12:00:00Z", view_count: unread ? null : 1, view_count_total: unread ? 0 : 1 }); finish(); },
    async setReadingNotes(_lib, _paper, notes) { state.writes++; (snapshot.paper.user_data as Record<string, unknown>).notes = notes; finish(); },
    async editReadingAnnotation(_lib, _paper, annotationId, note, type) { state.writes++; const row = snapshot.annotations.find(row => row.id === annotationId)!; row.note = note; if (type !== "note") row.has_note = Boolean(note); row.modified = "2026-10-04T12:00:00Z"; (snapshot.paper.user_data as Record<string, unknown>).last_annotated = row.modified; finish(); },
    async createReadingNote(_lib, _paper, note) { state.writes++; snapshot.annotations.push({ ...note, item_id: "lib:paper", created: "2026-10-04T12:00:00Z", modified: "2026-10-04T12:00:00Z", owner: "private-owner" }); (snapshot.paper.user_data as Record<string, unknown>).has_annotations = true; (snapshot.paper.user_data as Record<string, unknown>).last_annotated = "2026-10-04T12:00:00Z"; finish(); },
  };
  return { state, plans: new ReadingPlans(source), source };
}
test("reading notes/state edits restore exact original values and cache dispatch", async () => {
  const { plans, state } = fixture("ok");
  const original = structuredClone(state.snapshot);
  for (const action of [
    { kind: "set-read-state" as const, paperId: "paper", unread: false },
    { kind: "set-read-state" as const, paperId: "paper", unread: true },
    { kind: "set-record-notes" as const, paperId: "paper", notes: "Test" },
    { kind: "set-record-notes" as const, paperId: "paper", notes: null },
    { kind: "edit-annotation-note" as const, paperId: "paper", annotationId: "annotation", note: "New" },
    { kind: "edit-annotation-note" as const, paperId: "paper", annotationId: "annotation", note: "Original" },
  ]) {
    const preview = await plans.preview("lib", action);
    const receipt = await plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.status, "verified");
    assert.deepEqual(await plans.confirm(preview.planToken, "apply"), receipt);
    assert.equal((await new ReadingPlans(fixture("ok").source).reconcile(receipt)).writes, 0);
  }
  assert.equal(state.writes, 6);
  const restored = structuredClone(state.snapshot);
  delete (restored.paper.user_data as Record<string, unknown>).last_annotated;
  (restored.paper.user_data as Record<string, unknown>).modified = "before";
  delete restored.annotations[0]!.modified;
  assert.deepEqual(restored, original);
  const noOp = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: null });
  assert.equal((await plans.confirm(noOp.planToken, "apply")).noOp, true); assert.equal(state.writes, 6);
});
test("annotation preview includes exact selected original note provenance", async () => {
  const { plans } = fixture("ok");
  const preview = await plans.preview("lib", { kind: "edit-annotation-note", paperId: "paper", annotationId: "annotation", note: "" });
  assert.deepEqual(preview.originalAnnotation?.note, { present: true, value: "Original" });
  assert.equal(preview.originalAnnotation?.type, "highlight");
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
});
test("raw unknown metadata change, tombstone change and changed file prevent writes", async () => {
  for (const field of ["metadata", "tombstone", "file"]) {
    const { plans, state } = fixture("ok");
    const preview = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: "Test" });
    if (field === "metadata") (state.snapshot.paper.article as Record<string, unknown>).secretUnknown = false;
    if (field === "tombstone") state.snapshot.annotations[1]!.note = "Changed";
    if (field === "file") state.snapshot.paper.primary_file_hash = "b".repeat(64);
    await assert.rejects(plans.confirm(preview.planToken, "apply"), /reading_precondition_changed/);
    assert.equal(state.writes, 0);
  }
});
test("lost ack recovers by exact independent read; explicit conflict never recovers", async () => {
  for (const mode of ["lost", "conflict", "damage", "read-fails"] as const) {
    const { plans, state } = fixture(mode);
    const preview = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: "Test" });
    const receipt = await plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.status, mode === "lost" ? "verified" : "outcome-unknown");
    assert.ok(!JSON.stringify(receipt).includes("PRIVATE"));
    assert.deepEqual(await plans.confirm(preview.planToken, "apply"), receipt); assert.equal(state.writes, 1);
    if (mode === "conflict") assert.equal((await plans.reconcile(receipt)).status, "requires-investigation");
  }
});
test("create note preserves prior rows; lost ack can reconcile across restart without another create", async () => {
  const { plans, source, state } = fixture("lost");
  const preview = await plans.preview("lib", { kind: "create-note", paperId: "paper", fileSha256: "a".repeat(64), pageIndex: 0,
    position: [30, 30], note: "Synthetic validation", colorId: 1, geometryEvidence: "User verified PDF point", confirmedPdfSpace: true });
  const receipt = await plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified"); assert.equal(state.snapshot.annotations.length, 3);
  assert.equal((await new ReadingPlans(source).reconcile(receipt)).status, "verified"); assert.equal(state.writes, 1);
  state.snapshot.annotations[0]!.unknown = "changed";
  assert.equal((await new ReadingPlans(source).reconcile(receipt)).status, "requires-investigation");
  assert.ok(!JSON.stringify(receipt).includes("private-owner"));
});
test("invalid pages, unknown annotation types, stale session and absent-vs-null originals fail closed", async () => {
  const { plans, state } = fixture("ok");
  await assert.rejects(plans.preview("lib", { kind: "create-note", paperId: "paper", fileSha256: "a".repeat(64), pageIndex: 1,
    position: [1, 1], note: "Test", colorId: 1, geometryEvidence: "User point", confirmedPdfSpace: true }), /reading_annotation_file_unverified/);
  state.snapshot.annotations[0]!.type = "unknown";
  await assert.rejects(plans.preview("lib", { kind: "edit-annotation-note", paperId: "paper", annotationId: "annotation", note: "Test" }), /reading_annotation_not_editable/);
  delete (state.snapshot.paper.user_data as Record<string, unknown>).notes;
  const preview = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: null });
  assert.deepEqual(preview.originalNotes, { present: false }); assert.equal(preview.noOp, false);
  state.generation++;
  await assert.rejects(plans.confirm(preview.planToken, "apply"), /reading_session_changed/);
  assert.equal(state.writes, 0);
});
test("unsupported read histories are rejected before dispatch; known no-ops stay safe", async () => {
  for (const field of ["view_count_total", "last_read", "view_count", "missing", "unread"]) {
    const { plans, state } = fixture("ok"); const user = state.snapshot.paper.user_data as Record<string, unknown>;
    if (field === "missing") delete user.last_read_total;
    else user[field] = field === "unread" ? null : field === "last_read" ? "2020-01-01T00:00:00Z" : 3;
    await assert.rejects(plans.preview("lib", { kind: "set-read-state", paperId: "paper", unread: false }), /reading_history_not_supported/);
    assert.equal(state.writes, 0);
  }
  const { plans, state } = fixture("ok"); (state.snapshot.paper.user_data as Record<string, unknown>).view_count_total = 3;
  const preview = await plans.preview("lib", { kind: "set-read-state", paperId: "paper", unread: true });
  assert.equal((await plans.confirm(preview.planToken, "apply")).noOp, true); assert.equal(state.writes, 0);
});
test("last_annotated must equal selected modified timestamp and cannot decrease", async () => {
  const { plans, state } = fixture("ok");
  (state.snapshot.paper.user_data as Record<string, unknown>).last_annotated = "2030-01-01T00:00:00Z";
  const preview = await plans.preview("lib", { kind: "edit-annotation-note", paperId: "paper", annotationId: "annotation", note: "Test" });
  const receipt = await plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.verificationFailureReason, "reading_annotation_timestamp_invalid");
  assert.equal(state.writes, 1);
});
test("unknown create with missing initial readback reconciles exact saved proof in a fresh process without write", async () => {
  const { plans, source, state } = fixture("read-fails");
  const preview = await plans.preview("lib", { kind: "create-note", paperId: "paper", fileSha256: "a".repeat(64), pageIndex: 0,
    position: [30, 30], note: "Synthetic", colorId: 1, geometryEvidence: "User point", confirmedPdfSpace: true });
  const receipt = await plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.expectedDigest, null); assert.ok(receipt.creationProof);
  const fresh = new ReadingPlans({ ...source, async getReadingSnapshot() { return structuredClone(state.snapshot); } });
  assert.equal((await fresh.reconcile(receipt)).status, "verified"); assert.equal(state.writes, 1);
  state.snapshot.annotations[0]!.unknown = "damaged";
  assert.equal((await fresh.reconcile(receipt)).status, "requires-investigation"); assert.equal(state.writes, 1);
});
test("invalid revisions are rejected at preview without a write", async () => {
  for (const seq of [-1, "1", null, Number.MAX_SAFE_INTEGER + 1]) {
    const { plans, state } = fixture("ok"); state.snapshot.paper.seq = seq;
    await assert.rejects(plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: "Test" }), /reading_invalid_revision/);
    assert.equal(state.writes, 0);
  }
});
test("known exact creation ledger cannot be weakened by submitted-fields-only recovery proof", async () => {
  const { plans, source, state } = fixture("ok");
  const preview = await plans.preview("lib", { kind: "create-note", paperId: "paper", fileSha256: "a".repeat(64), pageIndex: 0,
    position: [30, 30], note: "Synthetic", colorId: 1, geometryEvidence: "User point", confirmedPdfSpace: true });
  const receipt = await plans.confirm(preview.planToken, "apply"); assert.equal(receipt.status, "verified");
  const created = state.snapshot.annotations.find(row => row.id === receipt.annotationId)!;
  created.owner = "changed-owner";
  assert.equal((await new ReadingPlans(source).reconcile(receipt)).status, "requires-investigation");
  created.owner = "private-owner"; created.server_added_content = "changed";
  assert.equal((await new ReadingPlans(source).reconcile(receipt)).status, "requires-investigation"); assert.equal(state.writes, 1);
});
test("known exact annotation and history timestamp ledgers cannot be weakened by causal proof", async () => {
  for (const annotation of [true, false]) {
    const { plans, source, state } = fixture("ok");
    const preview = await plans.preview("lib", annotation ? { kind: "edit-annotation-note", paperId: "paper", annotationId: "annotation", note: "Test" } : { kind: "set-read-state", paperId: "paper", unread: false });
    const receipt = await plans.confirm(preview.planToken, "apply"); assert.equal(receipt.status, "verified");
    const user = state.snapshot.paper.user_data as Record<string, unknown>;
    if (annotation) { user.last_annotated = "2027-01-01T00:00:00Z"; state.snapshot.annotations[0]!.modified = user.last_annotated; }
    else { user.last_read = "2027-01-01T00:00:00Z"; user.last_read_total = user.last_read; user.modified = user.last_read; }
    assert.equal((await new ReadingPlans(source).reconcile(receipt)).status, "requires-investigation"); assert.equal(state.writes, 1);
  }
});
test("lost annotation/read-state readback retains only explicit baseline proof, then reconciles without retry", async () => {
  for (const annotation of [true, false]) {
    const { plans, source, state } = fixture("read-fails");
    const preview = await plans.preview("lib", annotation ? { kind: "edit-annotation-note", paperId: "paper", annotationId: "annotation", note: "Test" } : { kind: "set-read-state", paperId: "paper", unread: false });
    const receipt = await plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.expectedDigest, null);
    const fresh = new ReadingPlans({ ...source, async getReadingSnapshot() { return structuredClone(state.snapshot); } });
    assert.equal((await fresh.reconcile(receipt)).status, "verified"); assert.equal(state.writes, 1);
    (state.snapshot.paper.article as Record<string, unknown>).secretUnknown = false;
    assert.equal((await fresh.reconcile(receipt)).status, "requires-investigation"); assert.equal(state.writes, 1);
  }
});
