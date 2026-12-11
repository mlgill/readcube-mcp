import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inventoryTags, TagManagementPlans, type TagSource } from "../src/tag-management.js";
import type { OrganizationPaper } from "../src/organization.js";
function fixture() {
  const papers: OrganizationPaper[] = ["a", "b"].map((id) => ({
    id,
    collection_id: "lib",
    deleted: false,
    article: { title: id, abstract: "preserve" },
    list_ids: ["list"],
    user_data: { tags: ["Alias", "Keep", "Canonical"], rating: 4 },
  }));
  let writes = 0;
  let scans = 0;
  const source: TagSource = {
    sessionGeneration: 1,
    async assertTagWritePermission() {
      return { accountId: "account" };
    },
    async scanPapers() {
      scans++;
      return {
        papers: structuredClone(papers),
        complete: true,
        sourceTotal: papers.length,
        scannedTotal: papers.length,
        nextCursor: null,
      };
    },
    discardSearch() {},
    async getPaper(_lib, id) {
      return structuredClone(papers.find((p) => p.id === id)!);
    },
    async setManagementTags(_lib, id, tags) {
      writes++;
      papers.find((p) => p.id === id)!.user_data.tags = [...tags];
    },
  };
  return { papers, source, writes: () => writes, scans: () => scans };
}
const request = {
  libraryId: "lib",
  pageSize: 100,
  maxPages: 10,
  mappings: [{ from: "Alias", to: "Canonical" }],
  selectedPaperIds: ["a", "b"],
};
const directory = () => mkdtemp(join(tmpdir(), "readcube-tags-test-"));
test("exact inventory uses two complete scans and counts each paper once", async () => {
  const f = fixture();
  f.papers[0]!.user_data.tags!.push("Alias");
  const result = await inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 });
  assert.equal(f.scans(), 2);
  assert.equal(result.tags.find((t) => t.name === "Alias")!.count, 2);
  assert.equal(result.hierarchyInferred, false);
});
test("explicit merge preserves memberships, unrelated metadata and tags, cannot replay", async () => {
  const f = fixture();
  const plans = new TagManagementPlans(f.source, await directory());
  const preview = await plans.preview(request);
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(f.writes(), 2);
  assert.equal(
    result.outcomes.every((o) => o.status === "verified"),
    true,
  );
  assert.deepEqual(f.papers[0]!.user_data.tags, ["Canonical", "Keep"]);
  assert.deepEqual(f.papers[0]!.list_ids, ["list"]);
  assert.equal(f.papers[0]!.article.abstract, "preserve");
  await assert.rejects(plans.confirm(preview.planToken, "apply"), /unavailable/);
  const recovered = await new TagManagementPlans(f.source, await directory()).reconcile(result.journalPath, "lib");
  assert.equal(recovered.readOnly, true);
  assert.equal(f.writes(), 2);
});
test("incomplete scans, changed scopes, unknown tags and identity collisions fail closed", async () => {
  const f = fixture();
  const original = f.source.scanPapers;
  f.source.scanPapers = async (q) => ({ ...(await original(q)), complete: false });
  await assert.rejects(inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 }), /incomplete/);
  f.source.scanPapers = original;
  f.papers[1]!.id = "a";
  await assert.rejects(
    inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 }),
    /duplicate_identity/,
  );
  f.papers[1]!.id = "b";
  f.papers[0]!.user_data.tags = null;
  const inventory = await inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 });
  assert.equal(inventory.complete, false);
  assert.deepEqual(inventory.unknownTagRecordIds, ["a"]);
  const plans = new TagManagementPlans(f.source, await directory());
  await assert.rejects(plans.preview(request), /unknown_tags/);
  const preview = await plans.preview({ ...request, selectedPaperIds: ["b"] });
  assert.deepEqual(preview.unknownTagRecordIds, ["a"]);
});
test("concurrent metadata change and permission/account changes prevent dispatch", async () => {
  const f = fixture();
  const p = new TagManagementPlans(f.source, await directory());
  const preview = await p.preview(request);
  f.papers[1]!.article.title = "changed";
  await assert.rejects(p.confirm(preview.planToken, "apply"), /precondition_changed/);
  assert.equal(f.writes(), 0);
  const second = await p.preview(request);
  f.source.assertTagWritePermission = async () => ({ accountId: "other" });
  await assert.rejects(p.confirm(second.planToken, "apply"), /account_changed/);
  assert.equal(f.writes(), 0);
  f.source.assertTagWritePermission = async () => {
    throw Error("permission_denied");
  };
  await assert.rejects(p.preview(request), /permission_denied/);
});
test("lost acknowledgement retains unknown despite matching state and stops batch; restart locks target", async () => {
  const f = fixture();
  const original = f.source.setManagementTags;
  f.source.setManagementTags = async (...args) => {
    await original(...args);
    throw Error("lost_ack");
  };
  const p = new TagManagementPlans(f.source, await directory());
  const preview = await p.preview(request);
  const result = await p.confirm(preview.planToken, "apply");
  assert.equal(f.writes(), 1);
  assert.equal(result.outcomes[0]!.status, "outcome-unknown");
  assert.deepEqual(result.notAttemptedPaperIds, ["b"]);
  const g = fixture();
  g.source.setManagementTags = async () => {
    throw Error("unknown");
  };
  const dir = await directory();
  const plans = new TagManagementPlans(g.source, dir);
  const first = await plans.preview(request);
  const uncertain = await plans.confirm(first.planToken, "apply");
  assert.equal(uncertain.outcomes[0]!.status, "outcome-unknown");
  const restarted = new TagManagementPlans(g.source, dir);
  const next = await restarted.preview(request);
  await assert.rejects(restarted.confirm(next.planToken, "apply"), /EEXIST/);
});
test("restart reconciliation and restoration reject changed account or requested library", async () => {
  const f = fixture();
  const plans = new TagManagementPlans(f.source, await directory());
  const preview = await plans.preview(request);
  const result = await plans.confirm(preview.planToken, "apply");
  await assert.rejects(plans.reconcile(result.journalPath, "other"), /scope_mismatch/);
  f.source.assertTagWritePermission = async () => ({ accountId: "other-account" });
  await assert.rejects(plans.reconcile(result.journalPath, "lib"), /account_changed/);
  await assert.rejects(plans.previewRestoration(result.journalPath, "lib", ["a"]), /account_changed/);
});
test("permission loss midway returns durable per-item outcomes and unattempted remainder", async () => {
  const f = fixture();
  let permissionChecks = 0;
  f.source.assertTagWritePermission = async () => {
    if (++permissionChecks === 4) throw Error("permission_denied");
    return { accountId: "account" };
  };
  const plans = new TagManagementPlans(f.source, await directory());
  const preview = await plans.preview(request);
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "permission-or-precondition-check-failed");
  assert.equal(result.stopReasonCode, "permission_denied");
  assert.equal(result.outcomes.length, 1);
  assert.deepEqual(result.notAttemptedPaperIds, ["b"]);
  assert.equal(f.writes(), 1);
});
test("mapping chains and cycles require explicit resolution", async () => {
  const f = fixture();
  const p = new TagManagementPlans(f.source, await directory());
  await assert.rejects(
    p.preview({
      ...request,
      mappings: [
        { from: "Alias", to: "Canonical" },
        { from: "Canonical", to: "New" },
      ],
    }),
    /chain_or_cycle/,
  );
  assert.equal(f.writes(), 0);
});
test("complete raw pagination may contain omitted deleted records; transport limits preflight whole batch", async () => {
  const f = fixture();
  const scan = f.source.scanPapers;
  f.source.scanPapers = async (q) => ({ ...(await scan(q)), sourceTotal: 3, scannedTotal: 3 });
  const inventory = await inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 });
  assert.equal(inventory.complete, true);
  assert.equal(inventory.paperCount, 2);
  const plans = new TagManagementPlans(f.source, await directory());
  await assert.rejects(plans.preview({ ...request, mappings: [{ from: "Alias", to: "a".repeat(201) }] }));
  f.papers[1]!.user_data.tags = ["Alias", ...Array.from({ length: 101 }, (_, i) => "tag" + i)];
  await assert.rejects(plans.preview(request));
  assert.equal(f.writes(), 0);
});
test("restoration reconstructs exact alias collision state, guarded against concurrent unrelated edits", async () => {
  const f = fixture();
  const plans = new TagManagementPlans(f.source, await directory());
  const first = await plans.preview(request);
  const result = await plans.confirm(first.planToken, "apply");
  const restore = await plans.previewRestoration(result.journalPath, "lib", ["a"]);
  await plans.confirm(restore.planToken, "apply");
  assert.deepEqual(f.papers[0]!.user_data.tags, ["Alias", "Canonical", "Keep"]);
  f.papers[1]!.list_ids.push("new-membership");
  await assert.rejects(plans.previewRestoration(result.journalPath, "lib", ["b"]), /precondition_changed/);
});
test("changed scan, wrong library identity, and partial write prevent misleading success", async () => {
  const f = fixture();
  const original = f.source.scanPapers;
  let count = 0;
  f.source.scanPapers = async (q) => {
    const value = await original(q);
    if (++count === 2) value.papers[0]!.article.title = "changed";
    return value;
  };
  await assert.rejects(inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 }), /changed/);
  f.source.scanPapers = original;
  f.papers[0]!.collection_id = "other";
  await assert.rejects(inventoryTags(f.source, { libraryId: "lib", pageSize: 100, maxPages: 10 }), /identity_mismatch/);
  f.papers[0]!.collection_id = "lib";
  const setter = f.source.setManagementTags;
  f.source.setManagementTags = async (...args) => {
    await setter(...args);
    f.papers[0]!.list_ids = [];
  };
  const plans = new TagManagementPlans(f.source, await directory());
  const preview = await plans.preview(request);
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.outcomes[0]!.status, "outcome-unknown");
  assert.deepEqual(result.notAttemptedPaperIds, ["b"]);
  await assert.rejects(plans.previewRestoration(result.journalPath, "lib", ["a"]), /requires_verified/);
});
