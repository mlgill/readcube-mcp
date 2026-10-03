import assert from "node:assert/strict";
import test from "node:test";
import { OrganizationPlans, type OrganizationSource, type OrganizationList, type OrganizationPaper } from "../src/organization.js";
import { ReadCubeError } from "../src/readcube.js";

function fixture() {
  const paper = { id: "p1", collection_id: "library-1", deleted: false, article: { title: "Keep title", authors: ["Author"] },
    ext_ids: { doi: "10.1000/fixture" }, files: [], user_data: { tags: ["existing"], rating: 2, notes: "Keep note", star: true, modified: "before" }, list_ids: ["old-list"] };
  const lists: OrganizationList[] = [
    { id: "list-1", collection_id: "library-1", name: "Target", deleted: false, item_ids: [], parent_id: null },
    { id: "old-list", collection_id: "library-1", name: "Old", deleted: false, item_ids: ["p1"], parent_id: null },
  ];
  const state = { paper, lists, generation: 1, writes: [] as string[], failAfterWrite: false, failRead: false, damage: false };
  const finish = () => { if (state.damage) state.paper.article.title = "Unexpected changed title"; if (state.failAfterWrite) throw new Error("Lost response with PRIVATE_DETAILS"); };
  const source: OrganizationSource = {
    get sessionGeneration() { return state.generation; },
    async listLists() { if (state.failRead) throw new Error("read failed"); return structuredClone(state.lists); },
    async getPaper() { if (state.failRead) throw new Error("read failed"); return structuredClone(state.paper); },
    async createOrganizationList(libraryId, name) { state.writes.push("create-list"); state.lists.push({ id: "new-list", collection_id: libraryId, name, deleted: false, item_ids: [], parent_id: null }); finish(); return { listId: "new-list" }; },
    async addOrganizationListItems(_library, listId, ids) { state.writes.push("add-items"); state.lists.find(list => list.id === listId)!.item_ids.push(...ids); state.paper.list_ids.push(listId); state.paper.user_data.modified = "after"; finish(); },
    async addOrganizationTags(_library, _paperId, tags) { state.writes.push("add-tags"); state.paper.user_data.tags.push(...tags); state.paper.user_data.modified = "after"; finish(); },
    async setOrganizationRating(_library, _paperId, rating) { state.writes.push("rating"); (state.paper.user_data as OrganizationPaper["user_data"]).rating = rating; state.paper.user_data.modified = "after"; finish(); },
    async repairOrganizationMetadata(_library, _paperId, fields) { state.writes.push("repair-metadata"); Object.assign(state.paper.article, fields); finish(); },
  };
  return { state, source, plans: new OrganizationPlans(source) };
}
const expectCode = (action: Promise<unknown>, code: string) => assert.rejects(action, error => error instanceof ReadCubeError && error.code === code);

test("preview is read-only; confirmation creates one explicit list and prevents replay", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "create-list", name: "New research" });
  assert.deepEqual(state.writes, []);
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  assert.deepEqual(state.writes, ["create-list"]);
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  assert.deepEqual(state.writes, ["create-list"]);
  await expectCode(plans.preview("library-1", { kind: "create-list", name: "New research" }), "organization_list_name_exists");
});

test("membership and tags add only missing values and preserve unrelated record fields", async () => {
  const { state, plans } = fixture();
  const membership = await plans.preview("library-1", { kind: "add-list-items", listId: "list-1", paperIds: ["p1", "p1"] });
  assert.equal((await plans.confirm(membership.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.list_ids, ["old-list", "list-1"]);
  const tags = await plans.preview("library-1", { kind: "add-tags", paperId: "p1", tags: ["existing", "new", "new"] });
  assert.equal((await plans.confirm(tags.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.user_data.tags, ["existing", "new"]);
  assert.equal(state.paper.user_data.notes, "Keep note");
  assert.equal(state.paper.user_data.star, true);
  assert.equal(state.paper.article.title, "Keep title");
  const noop = await plans.preview("library-1", { kind: "add-tags", paperId: "p1", tags: ["new"] });
  assert.equal((await plans.confirm(noop.planToken, "apply")).status, "verified");
  assert.deepEqual(state.writes, ["add-items", "add-tags"]);
});

test("ratings require an explicit bounded value including null to clear", async () => {
  const { state, plans } = fixture();
  for (const rating of [5, 1, null]) {
    const preview = await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating });
    assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
    assert.equal(state.paper.user_data.rating, rating);
  }
  await expectCode(plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 6 }), "invalid_organization_action");
  await expectCode(plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 0 }), "invalid_organization_action");
  await expectCode(plans.preview("library-1", { kind: "set-rating", paperId: "p1" } as never), "invalid_organization_action");
});

test("metadata repair uses explicit evidence and fields, preserving authors and identifiers", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "repair-metadata", paperId: "p1", fields: { title: "Verified title" }, evidence: "Publisher metadata reviewed for this exact paper" });
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  assert.equal(state.paper.article.title, "Verified title");
  assert.deepEqual(state.paper.article.authors, ["Author"]);
  assert.deepEqual(state.paper.ext_ids, { doi: "10.1000/fixture" });
  await expectCode(plans.preview("library-1", { kind: "repair-metadata", paperId: "p1", fields: {}, evidence: "Source" }), "invalid_organization_action");
  await expectCode(plans.preview("library-1", { kind: "repair-metadata", paperId: "p1", fields: { title: "New" }, evidence: "" }), "invalid_organization_action");
});

test("title-only repair detects article replacement or dropped custom metadata as uncertain", async () => {
  for (const damage of ["replace-article", "drop-custom-metadata"] as const) {
    const { state, source } = fixture();
    const richPaper = state.paper as typeof state.paper & { custom_metadata?: Record<string, unknown> };
    richPaper.custom_metadata = { publisher: "Keep publisher", nested: { unchanged: true } };
    source.repairOrganizationMetadata = async (_libraryId, _paperId, fields) => {
      state.writes.push("repair-metadata");
      if (damage === "replace-article") richPaper.article = { title: fields.title! } as typeof richPaper.article;
      else { Object.assign(richPaper.article, fields); delete richPaper.custom_metadata; }
    };
    const plans = new OrganizationPlans(source);
    const preview = await plans.preview("library-1", { kind: "repair-metadata", paperId: "p1", fields: { title: "Repaired" }, evidence: "Reviewed publisher metadata" });
    const result = await plans.confirm(preview.planToken, "apply");
    assert.equal(result.status, "outcome-unknown", damage);
    assert.equal(result.reason, "organization_readback_mismatch");
    assert.equal(result.retryAllowed, false);
    assert.deepEqual(state.writes, ["repair-metadata"]);
    await expectCode(plans.preview("library-1", { kind: "repair-metadata", paperId: "p1", fields: { title: "Repaired" }, evidence: "Retry source" }), "organization_outcome_requires_reconciliation");
  }
});

test("wrong identities and absent lists fail before writes; shallow list membership is ignored", async () => {
  const { state, plans } = fixture();
  await expectCode(plans.preview("library-1", { kind: "add-list-items", listId: "missing", paperIds: ["p1"] }), "organization_list_not_found");
  state.paper.collection_id = "other-library";
  await expectCode(plans.preview("library-1", { kind: "add-tags", paperId: "p1", tags: ["new"] }), "record_identity_mismatch");
  state.paper.collection_id = "library-1";
  assert.deepEqual(state.writes, []);
  state.lists[1]!.item_ids = [];
  const noop = await plans.preview("library-1", { kind: "add-list-items", listId: "old-list", paperIds: ["p1"] });
  assert.equal((await plans.confirm(noop.planToken, "apply")).status, "verified");
  assert.deepEqual(state.writes, []);
});

test("races and session changes invalidate plans without modifying a record", async () => {
  const { state, plans } = fixture();
  const first = await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 });
  state.paper.user_data.notes = "Concurrent note";
  await expectCode(plans.confirm(first.planToken, "apply"), "organization_precondition_changed");
  const second = await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 });
  state.generation++;
  await expectCode(plans.confirm(second.planToken, "apply"), "organization_session_changed");
  assert.deepEqual(state.writes, []);
});

test("lost responses reconcile exact state once and cannot replay the write", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "add-tags", paperId: "p1", tags: ["new"] });
  state.failAfterWrite = true;
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "verified");
  assert.equal(result.writeResponseFailed, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DETAILS/);
  assert.deepEqual(await plans.confirm(preview.planToken, "apply"), result);
  assert.deepEqual(state.writes, ["add-tags"]);
});

test("creation without a returned exact ID cannot credit a concurrent matching list", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "create-list", name: "New" });
  state.failAfterWrite = true;
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "outcome-unknown");
  assert.equal(result.reason, "organization_created_list_id_unavailable");
  assert.deepEqual(result.candidateListIds, ["new-list"]);
  assert.match(result.recovery!, /not ownership/);
  assert.deepEqual(await plans.confirm(preview.planToken, "apply"), result);
  assert.deepEqual(state.writes, ["create-list"]);
});

test("readback mismatches surface uncertainty including unexpected changes to unrelated fields", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 });
  state.damage = true;
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "outcome-unknown");
  assert.equal(result.retryAllowed, false);
  assert.equal(result.reason, "organization_readback_mismatch");
  assert.deepEqual(state.writes, ["rating"]);
  await expectCode(plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 }), "organization_outcome_requires_reconciliation");
});

test("readback failure after a committed mutation remains uncertain and stops", async () => {
  const { state, source } = fixture();
  const write = source.setOrganizationRating;
  source.setOrganizationRating = async (...args) => { await write(...args); state.failRead = true; };
  const plans = new OrganizationPlans(source);
  const preview = await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 3 });
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "outcome-unknown");
  assert.equal(result.reason, "organization_readback_failed");
  assert.deepEqual(state.writes, ["rating"]);
});

test("plans are detached from preview results and capacity is explicit", async () => {
  const { state, plans } = fixture();
  const preview = await plans.preview("library-1", { kind: "add-tags", paperId: "p1", tags: ["new"] });
  preview.action.kind === "add-tags" && preview.action.tags.push("injected");
  preview.before.papers[0]!.user_data.rating = 5;
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.user_data.tags, ["existing", "new"]);
  for (let index = 0; index < 20; index++) await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 });
  await expectCode(plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 }), "organization_plan_capacity");
  plans.clear();
  assert.ok((await plans.preview("library-1", { kind: "set-rating", paperId: "p1", rating: 4 })).planToken);
});
