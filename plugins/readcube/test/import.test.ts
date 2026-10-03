import assert from "node:assert/strict";
import test from "node:test";
import { DoiImporter } from "../src/import.js";
import { ReadCubeClient, ReadCubeError } from "../src/readcube.js";

const json = (value: unknown, cookie = false) => new Response(JSON.stringify(value), { headers: {
  "content-type": "application/json", ...(cookie ? { "set-cookie": "session=SYNTHETIC; Domain=readcube.com; Path=/; Secure; HttpOnly" } : {}),
} });
const paper = (id: string, doi: string) => ({ id, collection_id: "library", deleted: false,
  article: { title: "Synthetic paper" }, ext_ids: { doi }, user_data: {}, files: [], list_ids: [] });
const options = { pageSize: 100, maxPages: 2 };
async function fixture(mode: "ok" | "lost" | "response_schema" | "wrong_doi" | "wrong_id" | "merged" | "incomplete" | "denied" | "unsaved" | "readback_schema") {
  const records: ReturnType<typeof paper>[] = [];
  let writes = 0;
  let recordReads = 0;
  const controls: { failScan: boolean; malformedResponse: boolean; responseOverrides: Record<string, unknown>; mergedValue: unknown; readback: "normal" | "missing" | "wrong_id" | "wrong_library" | "deleted" | "wrong_doi" } = { failScan: false, malformedResponse: false, responseOverrides: {}, mergedValue: mode === "merged", readback: "normal" };
  const client = new ReadCubeClient(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/authentication/login") return json({ user: { id: "synthetic" } }, true);
    if (url.pathname === "/collections") return json({ collections: [{ id: "library", name: null, shared: false, status: "active" }] });
    assert.equal(new Headers(init?.headers).get("cookie"), "session=SYNTHETIC");
    assert.equal(init?.redirect, "manual");
    if (url.pathname.endsWith("/bulk")) {
      writes++;
      const body = JSON.parse(String(init?.body));
      assert.equal(init?.method, "POST");
      assert.equal(body.include_lists, true);
      assert.equal(body.data.length, 1);
      const operation = body.data[0];
      assert.equal(operation.type, "item"); assert.equal(operation.action, "create");
      const doi = operation.data.ext_ids.doi;
      assert.ok(["10.1000/new", "10.1000/second"].includes(doi));
      assert.deepEqual(operation.data, { id: operation.id, ext_ids: { doi }, resolve: true, resolve_files: false, merge: false });
      const created = paper(operation.id, doi);
      records.push(created);
      if (mode === "lost") throw Error("SYNTHETIC_PRIVATE_FAILURE");
      if (mode === "response_schema") return json({ result: "SYNTHETIC_PRIVATE_SCHEMA" });
      if (mode === "denied") return new Response("SYNTHETIC_PRIVATE_FAILURE", { status: 403 });
      return json({ result: [{ saved: mode !== "unsaved", merged: controls.mergedValue, object: { ...created, type: "item",
        ...(controls.malformedResponse ? { article: "SYNTHETIC_PRIVATE_SCHEMA" } : {}),
        ...controls.responseOverrides,
        ...(mode === "wrong_id" ? { id: "other" } : {}) } }] });
    }
    if (/\/items\/[^/]+$/.test(url.pathname)) {
      recordReads++;
      if (controls.readback === "missing") return new Response("SYNTHETIC_PRIVATE_MISSING", { status: 404 });
      const saved = records.find(record => record.id === url.pathname.split("/").at(-1));
      return json({ status: "ok", item: { ...saved, ...(mode === "wrong_doi" ? { ext_ids: { doi: "10.1000/other" } } : {}),
        ...(mode === "readback_schema" ? { article: "SYNTHETIC_PRIVATE_SCHEMA" } : {}),
        ...(controls.readback === "wrong_id" ? { id: "other" } : {}),
        ...(controls.readback === "wrong_library" ? { collection_id: "other" } : {}),
        ...(controls.readback === "deleted" ? { deleted: true } : {}),
        ...(controls.readback === "wrong_doi" ? { ext_ids: { doi: "10.1000/other" } } : {}) } });
    }
    if (controls.failScan) throw Error("SYNTHETIC_PRIVATE_SCAN");
    return json({ status: "ok", items: mode === "incomplete" ? [paper("p1", "10.1000/old")] : records,
      total: mode === "incomplete" ? 3 : records.length, scroll_id: "scroll" });
  }, async () => ({ email: "synthetic@example.invalid", password: "SYNTHETIC" }));
  await client.connect("synthetic-item", "synthetic-vault");
  return { client, importer: new DoiImporter(client), records, controls, writes: () => writes, recordReads: () => recordReads };
}

test("preview validates every input, scans all records, preserves duplicate IDs, and does not write", async () => {
  const f = await fixture("ok");
  f.records.push(paper("p1", "https://doi.org/10.1000/OLD"), paper("p2", "10.1000/old"));
  const plan = await f.importer.preview("library", ["10.1000/old", "doi:10.1000/new", "10.1000/NEW"], options);
  assert.equal(f.writes(), 0);
  assert.equal(plan.candidates.length, 2);
  assert.deepEqual(plan.candidates[0]?.existingPaperIds, ["p1", "p2"]);
  await assert.rejects(f.importer.preview("library", ["10.1000/new", "bad"], options), /invalid_doi/);
  await assert.rejects(f.importer.preview("other", ["10.1000/new"], options), /import_library_not_accessible/);
  await assert.rejects(f.importer.confirm(plan.planToken, false), /import_approval_required/);
  const receipt = await f.importer.confirm(plan.planToken, true);
  assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["already_present", "imported"]);
  assert.equal(f.writes(), 1);
  assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
  assert.equal(f.writes(), 1);
});

test("recheck detects intervening duplicates and removed existing records without writes", async () => {
  const f = await fixture("ok");
  const plan = await f.importer.preview("library", ["10.1000/new"], options);
  f.records.push(paper("intervening", "10.1000/new"));
  assert.equal((await f.importer.confirm(plan.planToken, true)).outcomes[0]?.status, "already_present");
  const present = await f.importer.preview("library", ["10.1000/new"], options);
  f.records.length = 0;
  const removed = (await f.importer.confirm(present.planToken, true)).outcomes[0];
  assert.equal(removed?.status, "not_attempted");
  assert.equal(removed?.reason, "preview_record_removed");
  assert.equal(f.writes(), 0);
});

test("observed merged:null imports normally and continues the approved batch", async () => {
  const f = await fixture("ok");
  f.controls.mergedValue = null;
  const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
  const receipt = await f.importer.confirm(plan.planToken, true);
  assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["imported", "imported"]);
  for (const outcome of receipt.outcomes) {
    assert.equal(outcome.reason, "exact_id_and_doi_readback_verified");
    assert.equal(outcome.writeFailureReason, null);
  }
  assert.equal(f.writes(), 2); assert.equal(f.recordReads(), 2);
  assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
  assert.equal(f.writes(), 2); assert.equal(f.recordReads(), 2);
});

test("true and unsupported merge values stay uncertain after diagnostic readback", async () => {
  for (const mergedValue of [true, "true", "", 1, 0, [], {}, [false]]) {
    const f = await fixture("ok");
    f.controls.malformedResponse = true;
    f.controls.mergedValue = mergedValue;
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["uncertain", "not_attempted"]);
    assert.equal(receipt.outcomes[0]?.writeFailureReason, "import_response_identity_mismatch");
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
  }
});

test("merge diagnostics expose only known response field labels", async () => {
  const f = await fixture("ok");
  f.controls.mergedValue = "SYNTHETIC_PRIVATE_MERGE";
  await assert.rejects(f.client.createDoiRecord("library", "synthetic-record", "10.1000/new"), error => {
    assert.ok(error instanceof ReadCubeError);
    assert.equal(error.code, "import_response_identity_mismatch");
    assert.deepEqual(error.fields, ["result.[].merged"]);
    assert.doesNotMatch(JSON.stringify(error), /SYNTHETIC_PRIVATE/);
    return true;
  });
});

test("contradictory acknowledgements block recovery even with malformed paper fields", async () => {
  for (const mode of ["merged", "unsaved"] as const) {
    const f = await fixture(mode);
    f.controls.malformedResponse = true;
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["uncertain", "not_attempted"]);
    assert.equal(receipt.outcomes[0]?.writeFailureReason, "import_response_identity_mismatch");
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
  }
});

test("provided identity conflicts block recovery even with malformed paper fields", async () => {
  for (const responseOverrides of [{ id: "other" }, { collection_id: "other" }, { type: "other" },
    { deleted: true }, { ext_ids: { doi: "10.1000/other" } }, { ext_ids: { doi: "not-a-doi" } }]) {
    const f = await fixture("ok");
    f.controls.malformedResponse = true;
    f.controls.responseOverrides = responseOverrides;
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["uncertain", "not_attempted"]);
    assert.equal(receipt.outcomes[0]?.writeFailureReason, "import_response_identity_mismatch");
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
  }
});

test("failed write responses recover only by one exact readback and cache the recovered receipt", async () => {
  for (const [mode, reason] of [["lost", "network_error"], ["response_schema", "unexpected_response_schema"],
    ["denied", "permission_denied"]] as const) {
    const f = await fixture(mode);
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["imported", "not_attempted"]);
    assert.equal(receipt.outcomes[0]?.reason, "exact_id_and_doi_readback_verified_after_write_failure");
    assert.equal(receipt.outcomes[0]?.writeFailureReason, reason);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.doesNotMatch(JSON.stringify(receipt), /SYNTHETIC_PRIVATE/);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    const again = await f.importer.preview("library", ["10.1000/new"], options);
    assert.equal(again.candidates[0]?.uncertain, false);
    assert.equal((await f.importer.confirm(again.planToken, true)).outcomes[0]?.status, "already_present");
    assert.equal(f.writes(), 1);
  }
});

test("explicit merged, unsaved and response identity conflicts remain uncertain despite exact diagnostic readback", async () => {
  for (const mode of ["merged", "unsaved", "wrong_id"] as const) {
    const f = await fixture(mode);
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.equal(receipt.outcomes[0]?.status, "uncertain");
    assert.equal(receipt.outcomes[0]?.reason, "import_response_identity_mismatch");
    assert.equal(receipt.outcomes[0]?.writeFailureReason, "import_response_identity_mismatch");
    assert.equal(receipt.outcomes[1]?.status, "not_attempted");
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    f.records.length = 0;
    const again = await f.importer.preview("library", ["10.1000/new"], options);
    assert.equal(again.candidates[0]?.uncertain, true);
    assert.equal((await f.importer.confirm(again.planToken, true)).outcomes[0]?.status, "not_attempted");
    assert.equal(f.writes(), 1);
  }
});

test("readback conflicts stay uncertain and never blindly retry", async () => {
  for (const [mode, reason] of [["wrong_doi", "import_doi_readback_mismatch"], ["readback_schema", "unexpected_response_schema"]] as const) {
    const f = await fixture(mode);
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.deepEqual(receipt.outcomes.map(outcome => outcome.status), ["uncertain", "not_attempted"]);
    assert.equal(receipt.outcomes[0]?.reason, reason);
    assert.equal(receipt.outcomes[1]?.reason, "prior_operation_stopped_batch");
    assert.equal(f.writes(), 1);
    assert.doesNotMatch(JSON.stringify(receipt), /SYNTHETIC_PRIVATE/);
    await f.importer.confirm(plan.planToken, true);
    f.records.length = 0;
    const again = await f.importer.preview("library", ["10.1000/new"], options);
    assert.equal(again.candidates[0]?.uncertain, true);
    const blocked = (await f.importer.confirm(again.planToken, true)).outcomes[0];
    assert.equal(blocked?.status, "not_attempted");
    assert.equal(blocked?.reason, "prior_create_outcome_uncertain");
    assert.equal(f.writes(), 1);
  }
});

test("failed write plus missing, mismatched or deleted exact record remains uncertain", async () => {
  for (const [readback, reason] of [["missing", "not_found"], ["wrong_id", "record_identity_mismatch"],
    ["wrong_library", "record_identity_mismatch"], ["deleted", "paper_deleted"], ["wrong_doi", "import_doi_readback_mismatch"]] as const) {
    const f = await fixture("response_schema");
    f.controls.readback = readback;
    const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
    const receipt = await f.importer.confirm(plan.planToken, true);
    assert.equal(receipt.outcomes[0]?.status, "uncertain");
    assert.equal(receipt.outcomes[0]?.reason, reason);
    assert.equal(receipt.outcomes[0]?.writeFailureReason, "unexpected_response_schema");
    assert.equal(receipt.outcomes[1]?.status, "not_attempted");
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.deepEqual(await f.importer.confirm(plan.planToken, true), receipt);
    assert.equal(f.writes(), 1); assert.equal(f.recordReads(), 1);
    assert.doesNotMatch(JSON.stringify(receipt), /SYNTHETIC_PRIVATE/);
  }
});

test("partial scan has no plan; reconnect invalidates old tokens", async () => {
  const partial = await fixture("incomplete");
  for (let attempt = 0; attempt < 25; attempt++) {
    await assert.rejects(partial.importer.preview("library", ["10.1000/new"], { pageSize: 1, maxPages: 1 }),
      error => error instanceof ReadCubeError && error.code === "import_requires_complete_library_scan");
  }
  assert.equal(partial.writes(), 0);
  const f = await fixture("ok");
  const plan = await f.importer.preview("library", ["10.1000/new"], options);
  await f.client.connect("synthetic-item", "synthetic-vault");
  await assert.rejects(f.importer.confirm(plan.planToken, true), /import_session_changed/);
  assert.equal(f.writes(), 0);
});

test("failed duplicate rechecks retain a sanitized actionable cause and make no writes", async () => {
  const f = await fixture("ok");
  const plan = await f.importer.preview("library", ["10.1000/new", "10.1000/second"], options);
  f.controls.failScan = true;
  const receipt = await f.importer.confirm(plan.planToken, true);
  assert.equal(receipt.outcomes[0]?.reason, "network_error");
  assert.equal(receipt.outcomes[0]?.status, "not_attempted");
  assert.equal(receipt.outcomes[1]?.reason, "prior_operation_stopped_batch");
  assert.doesNotMatch(JSON.stringify(receipt), /SYNTHETIC_PRIVATE/);
  assert.equal(f.writes(), 0);
});
