import assert from "node:assert/strict";
import test from "node:test";
import { OrganizationPlans, reconcileOrganizationReceipt, type OrganizationSource, type OrganizationList, type OrganizationPaper } from "../src/organization.js";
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
    async renameOrganizationList(_library, listId, name) { state.writes.push("rename-list"); state.lists.find(list => list.id === listId)!.name = name; finish(); },
    async removeOrganizationListItems(_library, listId) { state.writes.push("remove-items"); state.paper.list_ids = state.paper.list_ids.filter(id => id !== listId); finish(); },
    async setOrganizationTags(_library, _paperId, tags) { state.writes.push("set-tags"); state.paper.user_data.tags = tags; finish(); },
    async addOrganizationTags(_library, _paperId, tags) { state.writes.push("add-tags"); state.paper.user_data.tags.push(...tags); state.paper.user_data.modified = "after"; finish(); },
    async setOrganizationRating(_library, _paperId, rating) { state.writes.push("rating"); (state.paper.user_data as OrganizationPaper["user_data"]).rating = rating; state.paper.user_data.modified = "after"; finish(); },
    async repairOrganizationMetadata(_library, _paperId, fields) { state.writes.push("repair-metadata"); Object.assign(state.paper.article, fields); finish(); },
  };
  return { state, source, plans: new OrganizationPlans(source) };
}
const expectCode = (action: Promise<unknown>, code: string) => assert.rejects(action, error => error instanceof ReadCubeError && error.code === code);

test("list rename preserves parent and unrelated list metadata; duplicate names fail before writes", async () => {
  const { plans, state } = fixture();
  await expectCode(plans.preview("library-1", { kind: "rename-list", listId: "list-1", name: "Old" }), "organization_list_name_exists");
  const plan = await plans.preview("library-1", { kind: "rename-list", listId: "list-1", name: "Renamed" });
  const receipt = await plans.confirm(plan.planToken, "apply");
  assert.equal(receipt.status, "verified"); assert.equal(state.lists[0]!.name, "Renamed");
  assert.equal(state.lists[0]!.parent_id, null); assert.equal(state.lists[1]!.name, "Old");
  assert.deepEqual(await plans.confirm(plan.planToken, "apply"), receipt);
});

test("reparent preserves names and rejects cycles, missing parents, and changed preconditions", async () => {
  const f = fixture();
  f.source.reparentOrganizationList = async (_library, listId, parentId) => { f.state.writes.push("reparent"); f.state.lists.find(list => list.id === listId)!.parent_id = parentId; };
  await expectCode(f.plans.preview("library-1", { kind: "reparent-list", listId: "list-1", parentId: "list-1" }), "organization_list_parent_cycle");
  await expectCode(f.plans.preview("library-1", { kind: "reparent-list", listId: "list-1", parentId: "missing" }), "organization_list_not_found");
  const preview = await f.plans.preview("library-1", { kind: "reparent-list", listId: "list-1", parentId: "old-list" });
  const receipt = await f.plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified"); assert.equal(f.state.lists[0]!.name, "Target");
  assert.equal(f.state.lists[0]!.parent_id, "old-list");
  assert.equal((await reconcileOrganizationReceipt(f.source, receipt)).status, "matches-approved-result");
  await expectCode(f.plans.preview("library-1", { kind: "reparent-list", listId: "old-list", parentId: "list-1" }), "organization_list_parent_cycle");
  const restore = await f.plans.preview("library-1", { kind: "reparent-list", listId: "list-1", parentId: null });
  assert.equal((await f.plans.confirm(restore.planToken, "apply")).status, "verified");
});
test("observed omitted root parent verifies rename while a lost non-null parent remains uncertain", async () => {
  const f = fixture();
  f.source.renameOrganizationList = async (_library, listId, name) => { const list = f.state.lists.find(list => list.id === listId)!; list.name = name; delete list.parent_id; };
  const preview = await f.plans.preview("library-1", { kind: "rename-list", listId: "list-1", name: "Renamed" });
  assert.equal((await f.plans.confirm(preview.planToken, "apply")).status, "verified");
  f.state.lists[0]!.parent_id = "old-list";
  const nested = await f.plans.preview("library-1", { kind: "rename-list", listId: "list-1", name: "Nested renamed" });
  assert.equal((await f.plans.confirm(nested.planToken, "apply")).status, "outcome-unknown");
});

test("separate metadata groups preserve identifiers/custom fields and require explicit matching date/year", async () => {
  const f = fixture();
  const paper = f.state.paper as typeof f.state.paper & { custom_metadata: Record<string, string> };
  paper.custom_metadata = { publisher: "Keep publisher", language: "Keep language" };
  f.source.repairOrganizationRecordFields = async (_library, _paper, fields) => {
    f.state.writes.push("record-fields");
    for (const group of ["article", "ext_ids", "custom_metadata"] as const) if (fields[group]) for (const [field, value] of Object.entries(fields[group]!)) {
      if (value === "") delete (paper[group] as Record<string, unknown>)[field];
      else (paper[group] as Record<string, unknown>)[field] = value;
    }
  };
  await expectCode(f.plans.preview("library-1", { kind: "repair-record-fields", paperId: "p1", fields: { custom_metadata: { date: "2026" } }, evidence: "Fixture" }), "invalid_organization_action");
  const preview = await f.plans.preview("library-1", { kind: "repair-record-fields", paperId: "p1", fields: { article: { year: "2026", volume: "7" }, ext_ids: { pmid: "12345" }, custom_metadata: { date: "2026-10-04", url: "https://example.invalid/fixture" } }, evidence: "Fixture source" });
  const receipt = await f.plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified"); assert.equal(paper.ext_ids.doi, "10.1000/fixture");
  assert.equal(paper.custom_metadata.publisher, "Keep publisher"); assert.equal(paper.custom_metadata.language, "Keep language");
  assert.equal((await reconcileOrganizationReceipt(f.source, receipt)).status, "matches-approved-result");
  const clear = await f.plans.preview("library-1", { kind: "repair-record-fields", paperId: "p1", fields: { article: { year: "", volume: "" }, ext_ids: { pmid: "" }, custom_metadata: { date: "", url: "" } }, evidence: "Restore scoped fixture fields" });
  assert.equal((await f.plans.confirm(clear.planToken, "apply")).status, "verified");
  assert.deepEqual(paper.ext_ids, { doi: "10.1000/fixture" });
  assert.deepEqual(paper.custom_metadata, { publisher: "Keep publisher", language: "Keep language" });
});

test("move verifies destination before specified source removal and preserves other memberships", async () => {
  const { source, plans, state } = fixture();
  state.paper.list_ids.push("unrelated-list");
  const plan = await plans.preview("library-1", { kind: "move-list-items", destinationListId: "list-1", sourceListIds: ["old-list"], paperIds: ["p1"] });
  const remove = source.removeOrganizationListItems;
  source.removeOrganizationListItems = async (...arguments_) => {
    assert.ok(state.paper.list_ids.includes("list-1")); return remove(...arguments_);
  };
  const receipt = await plans.confirm(plan.planToken, "apply");
  assert.equal(receipt.status, "verified"); assert.deepEqual(state.paper.list_ids, ["unrelated-list", "list-1"]);
  assert.deepEqual(state.writes, ["add-items", "remove-items"]);
  assert.deepEqual(receipt.steps.map(step => step.stage), ["add-destination", "remove-source:old-list"]);
  assert.deepEqual(receipt.paperOutcomes, [{ paperId: "p1", status: "verified" }]);
  assert.equal((await reconcileOrganizationReceipt(source, JSON.parse(JSON.stringify(receipt)))).status, "matches-approved-result");
  assert.deepEqual(state.writes, ["add-items", "remove-items"]);
});

test("lost destination response leaves sources intact and a partial receipt; restart reconciliation never writes", async () => {
  const { source, plans, state } = fixture();
  const plan = await plans.preview("library-1", { kind: "move-list-items", destinationListId: "list-1", sourceListIds: ["old-list"], paperIds: ["p1"] });
  state.failAfterWrite = true;
  const receipt = await plans.confirm(plan.planToken, "apply");
  assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.steps[0]!.status, "verified");
  assert.deepEqual(state.paper.list_ids, ["old-list", "list-1"]); assert.deepEqual(state.writes, ["add-items"]);
  assert.equal(receipt.paperOutcomes[0]!.status, "partial-or-changed");
  assert.equal((await reconcileOrganizationReceipt(source, receipt)).status, "requires-investigation");
  await expectCode(plans.preview("library-1", { kind: "remove-tags", paperIds: ["p1"], tags: ["existing"] }), "organization_outcome_requires_reconciliation");
  assert.deepEqual(state.writes, ["add-items"]);
});

test("destination mismatch prevents source removal; removal and tag rename preserve unrelated data", async () => {
  const first = fixture();
  first.state.damage = true;
  const move = await first.plans.preview("library-1", { kind: "move-list-items", destinationListId: "list-1", sourceListIds: ["old-list"], paperIds: ["p1"] });
  assert.equal((await first.plans.confirm(move.planToken, "apply")).status, "outcome-unknown");
  assert.deepEqual(first.state.writes, ["add-items"]); assert.ok(first.state.paper.list_ids.includes("old-list"));
  const { plans, state } = fixture();
  state.paper.user_data.tags.push("keep", "renamed");
  const rename = await plans.preview("library-1", { kind: "rename-tag", paperIds: ["p1"], tag: "existing", renameTo: "renamed" });
  assert.equal((await plans.confirm(rename.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.user_data.tags, ["renamed", "keep"]);
  const remove = await plans.preview("library-1", { kind: "remove-tags", paperIds: ["p1"], tags: ["renamed"] });
  assert.equal((await plans.confirm(remove.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.user_data.tags, ["keep"]); assert.equal(state.paper.user_data.notes, "Keep note");
  const membership = await plans.preview("library-1", { kind: "remove-list-items", listId: "old-list", paperIds: ["p1"] });
  assert.equal((await plans.confirm(membership.planToken, "apply")).status, "verified");
  assert.deepEqual(state.paper.list_ids, []);
});

test("interrupted multi-record move names every unattempted target in the receipt", async () => {
  const { source, plans, state } = fixture();
  const second = structuredClone(state.paper); second.id = "p2";
  const getPaper = source.getPaper;
  source.getPaper = async (library, id) => id === "p2" ? structuredClone(second) : getPaper(library, id);
  const plan = await plans.preview("library-1", { kind: "move-list-items", destinationListId: "list-1", sourceListIds: ["old-list"], paperIds: ["p1", "p2"] });
  state.failAfterWrite = true;
  const receipt = await plans.confirm(plan.planToken, "apply");
  assert.deepEqual(receipt.attemptedPaperIds, ["p1"]);
  assert.deepEqual(receipt.notAttemptedPaperIds, ["p2"]);
  assert.deepEqual(receipt.paperOutcomes, [{ paperId: "p1", status: "partial-or-changed" }, { paperId: "p2", status: "unchanged" }]);
  assert.deepEqual(state.writes, ["add-items"]);
});

test("one inaccessible final readback preserves other records' verified outcomes", async () => {
  const { source, plans, state } = fixture();
  const second = structuredClone(state.paper); second.id = "p2";
  const getPaper = source.getPaper;
  source.getPaper = async (library, id) => {
    if (id !== "p2") return getPaper(library, id);
    if (state.writes.length) throw new ReadCubeError("permission_denied");
    return structuredClone(second);
  };
  const plan = await plans.preview("library-1", { kind: "add-list-items", listId: "list-1", paperIds: ["p1", "p2"] });
  const receipt = await plans.confirm(plan.planToken, "apply");
  assert.equal(receipt.status, "outcome-unknown"); assert.equal(receipt.reason, "permission_denied");
  assert.deepEqual(receipt.paperOutcomes, [{ paperId: "p1", status: "verified" }, { paperId: "p2", status: "readback-unavailable" }]);
  assert.deepEqual(receipt.attemptedPaperIds, ["p1", "p2"]); assert.deepEqual(receipt.notAttemptedPaperIds, []);
  const reconciled = await reconcileOrganizationReceipt(source, receipt);
  assert.equal(reconciled.status, "requires-investigation");
  if (!("outcomes" in reconciled)) return;
  assert.deepEqual(reconciled.outcomes.map(outcome => ({ paperId: outcome.paperId, status: outcome.status })), [{ paperId: "p1", status: "matches-approved-result" }, { paperId: "p2", status: "readback-unavailable" }]);
  assert.deepEqual(await plans.confirm(plan.planToken, "apply"), receipt); assert.deepEqual(state.writes, ["add-items"]);
});

test("reordered list enumeration does not invalidate equivalent preview or reconciliation", async () => {
  const { source, plans, state } = fixture();
  const plan = await plans.preview("library-1", { kind: "rename-list", listId: "list-1", name: "Renamed" });
  state.lists.reverse();
  const receipt = await plans.confirm(plan.planToken, "apply"); assert.equal(receipt.status, "verified");
  state.lists.reverse();
  assert.equal((await reconcileOrganizationReceipt(source, receipt)).status, "matches-approved-result");
  assert.deepEqual(state.writes, ["rename-list"]);
});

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
