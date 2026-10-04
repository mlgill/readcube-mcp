import assert from "node:assert/strict";
import test from "node:test";
import { ReadingPlans, type ReadingSnapshot, type ReadingSource } from "../src/reading-state.js";

const timestamp = "2026-10-04T12:00:00Z";
const single = { unread: false, last_read: timestamp, last_read_total: timestamp, view_count: 1, view_count_total: 1 };
const histories: { name: string; fields: Record<string, unknown>; missing: string | null }[] = [
  { name: "multiple personal views", fields: { ...single, view_count: 3, view_count_total: 3 }, missing: null },
  { name: "shared-reader total exceeds own count", fields: { ...single, view_count_total: 4 }, missing: null },
  { name: "total timestamp differs", fields: { ...single, last_read_total: "2026-10-04T13:00:00Z" }, missing: null },
  { name: "malformed matching timestamps", fields: { ...single, last_read: "invalid", last_read_total: "invalid" }, missing: null },
  { name: "missing total timestamp", fields: { ...single }, missing: "last_read_total" },
  { name: "missing own count", fields: { ...single }, missing: "view_count" },
  { name: "null personal timestamp", fields: { ...single, last_read: null }, missing: null },
  { name: "null total timestamp", fields: { ...single, last_read_total: null }, missing: null },
  { name: "null personal count", fields: { ...single, view_count: null }, missing: null },
  { name: "null total count", fields: { ...single, view_count_total: null }, missing: null },
  { name: "string count", fields: { ...single, view_count: "1" }, missing: null },
  { name: "unread with preserved prior history", fields: { ...single, unread: true }, missing: null },
];
function fixture(fields: Record<string, unknown>, missing: string | null) {
  const user = { ...fields, notes: "Preserve research note", unknown: { historyOwner: "keep" } };
  if (missing !== null) delete (user as Record<string, unknown>)[missing];
  const snapshot: ReadingSnapshot = { paper: { id: "paper", collection_id: "library", deleted: false,
    article: { title: "Preserve metadata", unknown: [1, null, "keep"] }, user_data: user,
    files: [{ sha256: "a".repeat(64), pages: 1, file_type: "pdf" }], primary_file_hash: "a".repeat(64), list_ids: ["list"] },
    annotations: [{ id: "mark", item_id: "library:paper", type: "highlight", note: "Preserve annotation", rects: [[1, 2, 3, 4]] },
      { id: "deleted", item_id: "library:paper", type: "note", deleted: true, note: "Preserve tombstone" }] };
  let writes = 0;
  const forbiddenWrite = async () => { writes++; throw new Error("Unexpected provider write"); };
  const source: ReadingSource = { sessionGeneration: 1, async getReadingSnapshot() { return structuredClone(snapshot); },
    setReadingState: forbiddenWrite, setReadingNotes: forbiddenWrite, editReadingAnnotation: forbiddenWrite, createReadingNote: forbiddenWrite };
  return { plans: new ReadingPlans(source), snapshot, writes: () => writes };
}
for (const history of histories) {
  test(`O17 unsupported history rejects transition and preserves exact snapshot: ${history.name}`, async () => {
    const f = fixture(history.fields, history.missing), before = JSON.stringify(f.snapshot);
    await assert.rejects(f.plans.preview("library", { kind: "set-read-state", paperId: "paper", unread: !history.fields.unread }), /reading_history_not_supported/);
    assert.equal(f.writes(), 0); assert.equal(JSON.stringify(f.snapshot), before);
  });
  test(`O17 unsupported history permits only unchanged no-op: ${history.name}`, async () => {
    const f = fixture(history.fields, history.missing), before = JSON.stringify(f.snapshot);
    const preview = await f.plans.preview("library", { kind: "set-read-state", paperId: "paper", unread: history.fields.unread as boolean });
    const receipt = await f.plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.noOp, true); assert.equal(receipt.attempted, false); assert.equal(receipt.status, "verified");
    assert.deepEqual(await f.plans.confirm(preview.planToken, "apply"), receipt);
    assert.equal(f.writes(), 0); assert.equal(JSON.stringify(f.snapshot), before);
  });
}
