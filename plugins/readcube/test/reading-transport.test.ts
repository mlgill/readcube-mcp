import assert from "node:assert/strict";
import test from "node:test";
import { ReadCubeClient } from "../src/readcube.js";
import { ReadingPlans } from "../src/reading-state.js";
const json = (value: unknown, headers: Record<string, string>) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json", ...headers } });
function fixture(mode: "ok" | "merged-malformed" | "unsaved-malformed" | "wrong-id" | "bad-revision" | "wrong-annotation") {
  const paper = { id: "paper", collection_id: "lib", deleted: false, seq: 5, article: { title: "Keep", hidden: "Preserve" },
    ext_ids: {}, user_data: { notes: null, unread: true, hidden: "Preserve", last_read: null, last_read_total: null, view_count: null, view_count_total: 0 }, files: [], list_ids: [], custom_metadata: {} };
  const annotation = { id: "annotation", item_id: "lib:paper", type: "note", note: "Original", renderer: "pdfjs", user_email: "PRIVATE_OWNER" };
  const writes: { path: string; method: string; body: unknown }[] = [];
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/authentication/login") return json({ user: { id: "user" } }, { "set-cookie": "session=private; Domain=.readcube.com; Path=/; Secure" });
    if (url.hostname === "services.readcube.com") return json({ collections: [{ id: "lib", name: null, shared: false, status: "active" }] }, {});
    if (options?.method === "POST" || options?.method === "PATCH") {
      const body = JSON.parse(String(options.body)); writes.push({ path: url.pathname, method: options.method, body });
      paper.seq++;
      if (mode === "bad-revision") paper.seq = 4;
      if (url.pathname.endsWith("set_notes")) paper.user_data.notes = body.notes;
      else if (url.pathname.includes("annotations/")) { annotation.note = body.note; if (mode === "wrong-annotation") return json({ status: "ok", annotation: { id: "other", item_id: "lib:paper" } }, {}); }
      else {
        paper.user_data.unread = body.action_name === "unview";
        if (mode === "merged-malformed") return json({ result: [{ saved: true, merged: true, object: { id: "paper", article: false } }] }, {});
        if (mode === "unsaved-malformed") return json({ result: [{ saved: false, object: { article: false } }] }, {});
        if (mode === "wrong-id") return json({ result: [{ saved: true, object: { id: "other", collection_id: "lib" } }] }, {});
        return json({ result: [{ saved: true, merged: null, object: paper }] }, {});
      }
      return json({ status: "ok" }, {});
    }
    if (url.pathname.endsWith("annotations")) return json({ status: "ok", annotations: [annotation] }, {});
    return json({ status: "ok", item: paper }, {});
  };
  return { client: new ReadCubeClient(fetcher, async () => ({ email: "fixture@example.invalid", password: "private" })), writes };
}
test("reading request contracts are exact fixed-origin envelopes and raw unknown fields stay private", async () => {
  const { client, writes } = fixture("ok"); await client.connect("fixture", "fixture");
  const snapshot = await client.getReadingSnapshot("lib", "paper");
  assert.equal((snapshot.paper.article as Record<string, unknown>).hidden, "Preserve");
  assert.equal(snapshot.annotations[0]!.user_email, "PRIVATE_OWNER");
  const plans = new ReadingPlans(client);
  const notes = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: "New" });
  const result = await plans.confirm(notes.planToken, "apply"); assert.equal(result.status, "verified");
  assert.deepEqual(result.revision, { before: 5, after: 6 });
  assert.ok(!JSON.stringify(notes).includes("PRIVATE_OWNER")); assert.ok(!JSON.stringify(result).includes("PRIVATE_OWNER"));
  await client.setReadingState("lib", "paper", false);
  await client.editReadingAnnotation("lib", "paper", "annotation", "Edit", "note");
  await client.editReadingAnnotation("lib", "paper", "annotation", "", "underline");
  assert.deepEqual(writes, [
    { path: "/collections/lib/items/paper/set_notes", method: "POST", body: { notes: "New" } },
    { path: "/collections/lib/bulk_single", method: "POST", body: { type: "item", action_name: "view", data: [{ id: "paper", data: {} }], include_lists: true } },
    { path: "/collections/lib/items/paper/annotations/annotation", method: "PATCH", body: { note: "Edit" } },
    { path: "/collections/lib/items/paper/annotations/annotation", method: "PATCH", body: { note: "", has_note: false } },
  ]);
});
test("contradictory bulk acknowledgements block recovery before malformed unrelated payload parsing", async () => {
  for (const mode of ["merged-malformed", "unsaved-malformed", "wrong-id"] as const) {
    const { client, writes } = fixture(mode); await client.connect("fixture", "fixture"); const plans = new ReadingPlans(client);
    const preview = await plans.preview("lib", { kind: "set-read-state", paperId: "paper", unread: false });
    const receipt = await plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.writeFailureReason, "reading_response_identity_mismatch");
    assert.equal((await plans.reconcile(receipt)).status, "requires-investigation");
    await plans.confirm(preview.planToken, "apply"); assert.equal(writes.length, 1);
  }
});
test("decreased sequence fails verification despite saved requested notes", async () => {
  const { client } = fixture("bad-revision"); await client.connect("fixture", "fixture"); const plans = new ReadingPlans(client);
  const preview = await plans.preview("lib", { kind: "set-record-notes", paperId: "paper", notes: "Test" });
  const receipt = await plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "outcome-unknown");
  assert.equal((await plans.reconcile(receipt)).status, "requires-investigation");
});
test("explicit contradictory selected annotation response identity fails before recovery", async () => {
  const { client, writes } = fixture("wrong-annotation"); await client.connect("fixture", "fixture");
  await assert.rejects(client.editReadingAnnotation("lib", "paper", "annotation", "Test", "note"), /reading_response_identity_mismatch/);
  assert.equal(writes.length, 1);
});
