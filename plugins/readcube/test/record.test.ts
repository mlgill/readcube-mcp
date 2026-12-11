import assert from "node:assert/strict";
import test from "node:test";
import { ReadCubeClient } from "../src/readcube.js";
import { ManualRecordPlans, reconcileManualRecordReceipt } from "../src/record.js";

const input = {
  article: { title: "Synthetic manual record", authors: ["Fixture"], year: "2026", journal: "Fixture journal" },
  custom_metadata: { date: "2026" },
};
const budget = { pageSize: 100, maxPages: 2 };
async function fixture(
  mode: "ok" | "lost" | "merged" | "missing" | "damaged" | "numeric-year" | "unexpected-identifier",
) {
  const records: any[] = [];
  let writes = 0;
  const json = (value: unknown, cookie: boolean) =>
    new Response(JSON.stringify(value), {
      headers: {
        "content-type": "application/json",
        ...(cookie ? { "set-cookie": "session=SYNTHETIC; Domain=readcube.com; Path=/; Secure; HttpOnly" } : {}),
      },
    });
  const client = new ReadCubeClient(
    async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/authentication/login") return json({ user: { id: "fixture" } }, true);
      if (path === "/collections")
        return json({ collections: [{ id: "lib", name: null, shared: false, status: "active" }] }, false);
      if (path.endsWith("/bulk")) {
        writes++;
        const body = JSON.parse(String(init?.body)),
          operation = body.data[0];
        assert.deepEqual(operation.data, {
          ...input,
          id: operation.id,
          ext_ids: {},
          resolve: false,
          skip_resolve: true,
          resolve_files: false,
          merge: false,
        });
        const paper = {
          id: operation.id,
          collection_id: "lib",
          deleted: false,
          article: input.article,
          custom_metadata: input.custom_metadata,
          ext_ids: {},
          user_data: {},
          files: [],
          list_ids: [],
        };
        records.push(structuredClone(paper));
        if (mode === "numeric-year") records[0].article.year = 2026;
        if (mode === "lost") throw new Error("PRIVATE_FAILURE");
        return json(
          {
            result: [
              {
                saved: true,
                merged: mode === "merged" ? true : null,
                object: {
                  ...paper,
                  type: "item",
                  ...(mode === "unexpected-identifier" ? { article: "malformed", ext_ids: { pmid: "12345" } } : {}),
                },
              },
            ],
          },
          false,
        );
      }
      if (/\/items\/[^/]+$/.test(path)) {
        if (mode === "missing") return new Response("", { status: 404 });
        const paper = structuredClone(records.find((paper) => paper.id === path.split("/").at(-1)));
        if (mode === "damaged") paper.article.authors = ["Wrong"];
        return json({ status: "ok", item: paper }, false);
      }
      return json({ status: "ok", items: records, total: records.length, scroll_id: "scroll" }, false);
    },
    async () => ({ email: "fixture@example.invalid", password: "fixture" }),
  );
  await client.connect("fixture", "fixture");
  return { client, plans: new ManualRecordPlans(client), records, writes: () => writes };
}
test("manual preview and exact readback disable resolution, merging and files; cached replay never creates twice", async () => {
  const f = await fixture("ok"),
    preview = await f.plans.preview("lib", input, budget);
  assert.equal(f.writes(), 0);
  const receipt = await f.plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified");
  assert.equal(receipt.writeFailureReason, null);
  assert.deepEqual(await f.plans.confirm(preview.planToken, "apply"), receipt);
  assert.equal(f.writes(), 1);
  await assert.rejects(f.plans.preview("lib", input, budget), /manual_record_duplicate_candidate/);
});
test("observed numeric year canonicalization verifies without broad coercion; restart reconciliation is read-only", async () => {
  const f = await fixture("numeric-year"),
    preview = await f.plans.preview("lib", input, budget);
  const receipt = await f.plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified");
  assert.equal(
    (await reconcileManualRecordReceipt(f.client, JSON.parse(JSON.stringify(receipt)))).status,
    "matches-approved-result",
  );
  assert.equal(f.writes(), 1);
  f.records[0].article.title = 2026;
  assert.equal((await reconcileManualRecordReceipt(f.client, receipt)).status, "requires-investigation");
  assert.equal(f.writes(), 1);
});
test("intervening exact title author year candidate blocks creation", async () => {
  const f = await fixture("ok"),
    preview = await f.plans.preview("lib", input, budget);
  f.records.push({
    id: "other",
    collection_id: "lib",
    deleted: false,
    article: input.article,
    custom_metadata: input.custom_metadata,
    ext_ids: {},
    user_data: {},
    files: [],
    list_ids: [],
  });
  assert.equal((await f.plans.confirm(preview.planToken, "apply")).status, "not-attempted");
  assert.equal(f.writes(), 0);
});
test("same-title incomplete metadata and invalid dates fail closed before creation", async () => {
  const f = await fixture("ok");
  f.records.push({
    id: "other",
    collection_id: "lib",
    deleted: false,
    article: { title: input.article.title },
    custom_metadata: {},
    ext_ids: {},
    user_data: {},
    files: [],
    list_ids: [],
  });
  await assert.rejects(f.plans.preview("lib", input, budget), /manual_record_duplicate_candidate/);
  await assert.rejects(
    f.plans.preview("lib", { ...input, custom_metadata: { date: "2026-02-30" } }, budget),
    /invalid_manual_record/,
  );
  assert.equal(f.writes(), 0);
});
test("manual create transport failure recovers exact readback, explicit merges and failed identity stay uncertain", async () => {
  for (const mode of ["lost", "merged", "missing", "damaged", "unexpected-identifier"] as const) {
    const f = await fixture(mode),
      preview = await f.plans.preview("lib", input, budget);
    const receipt = await f.plans.confirm(preview.planToken, "apply");
    assert.equal(receipt.status, mode === "lost" ? "verified" : "outcome-unknown");
    assert.deepEqual(await f.plans.confirm(preview.planToken, "apply"), receipt);
    assert.equal(f.writes(), 1);
    if (mode === "merged" || mode === "unexpected-identifier") {
      const reconciliation = await reconcileManualRecordReceipt(f.client, receipt);
      assert.equal(reconciliation.status, "requires-investigation");
      assert.equal(reconciliation.reason, "import_response_identity_mismatch");
    }
  }
});
