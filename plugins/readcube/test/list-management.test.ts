import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, chmod, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ListManagementPlans,
  type ListManagementSource,
  type ManagementAccess,
  type ManagementList,
  type ManagementPaper,
} from "../src/list-management.js";
import { ReadCubeError } from "../src/readcube.js";

const input = {
  libraryId: "library",
  pageSize: 100,
  maxPages: 10,
  action: { kind: "delete-empty-list" as const, listId: "empty" },
};
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "readcube-list-management-"));
  await chmod(path, 0o700);
  return realpath(path);
}
function fixture() {
  const access: ManagementAccess = {
    accountId: "account",
    libraryId: "library",
    capabilities: {
      editLists: true,
      deleteLists: true,
      editSmartLists: true,
      deleteSmartLists: true,
      shareSmartLists: true,
    },
  };
  let lists: ManagementList[] = [
    { id: "empty", collection_id: "library", name: "Empty", deleted: false, parent_id: null, public_id: null },
    { id: "other", collection_id: "library", name: "Other", deleted: false, parent_id: null, public_id: null },
  ];
  const papers: ManagementPaper[] = [
    {
      id: "paper",
      collection_id: "library",
      deleted: false,
      list_ids: ["other"],
      article: { title: "Preserve" },
      user_data: { tags: ["unrelated"] },
      custom_metadata: { opaque: "keep" },
    },
  ];
  let writes = 0,
    complete = true;
  const source: ListManagementSource = {
    sessionGeneration: 1,
    getManagementAccess: async () => structuredClone(access),
    readManagementLists: async () => ({ complete, lists: structuredClone(lists) }),
    scanManagementPapers: async () => ({ complete, papers: structuredClone(papers) }),
    deleteManagementList: async (l, id) => {
      assert.equal(l, "library");
      writes++;
      lists = lists.filter((v) => v.id !== id);
    },
    reparentOrganizationList: async (l, id, parent) => {
      assert.equal(l, "library");
      writes++;
      lists.find((v) => v.id === id)!.parent_id = parent;
    },
  };
  return {
    source,
    access,
    papers,
    plans: new ListManagementPlans(source),
    get lists() {
      return lists;
    },
    get writes() {
      return writes;
    },
    set complete(v: boolean) {
      complete = v;
    },
  };
}
test("empty childless unshared list deletion preserves papers and other lists, durable replay is read-only", async () => {
  const f = fixture(),
    dir = await directory(),
    preview = await f.plans.preview(input);
  assert.equal(f.writes, 0);
  const receipt = (await f.plans.confirm(preview.planToken, "apply", dir)) as { status: string; journalPath: string };
  assert.equal(receipt.status, "verified");
  assert.equal(f.writes, 1);
  assert.deepEqual(await f.plans.confirm(preview.planToken, "apply", dir), receipt);
  assert.equal(f.writes, 1);
  const restarted = new ListManagementPlans(f.source);
  assert.equal((await restarted.reconcile(receipt.journalPath)).status, "matches-expected");
  assert.equal(f.writes, 1);
  await assert.rejects(restarted.confirm(preview.planToken, "apply", dir), /invalid_or_expired/);
});
test("delete rejects membership, children, sharing, unknown sharing and wrong identity", async () => {
  for (const fault of ["members", "children", "sharing", "unknown", "identity"]) {
    const f = fixture();
    if (fault === "members") f.papers[0]!.list_ids.push("empty");
    if (fault === "children") f.lists[1]!.parent_id = "empty";
    if (fault === "sharing") f.lists[0]!.public_id = "public";
    if (fault === "unknown") delete (f.lists[0] as Partial<ManagementList>).public_id;
    if (fault === "identity") f.lists[0]!.collection_id = "elsewhere";
    await assert.rejects(f.plans.preview(input));
    assert.equal(f.writes, 0);
  }
});
test("complete stable scans and verified permission required", async () => {
  for (const fault of ["partial", "denied", "unknown", "duplicate", "drift"]) {
    const f = fixture();
    if (fault === "partial") f.complete = false;
    if (fault === "denied") f.access.capabilities.deleteLists = false;
    if (fault === "unknown") f.access.capabilities.deleteLists = null;
    if (fault === "duplicate") f.lists.push(structuredClone(f.lists[0]!));
    if (fault === "drift") {
      let calls = 0;
      const read = f.source.scanManagementPapers;
      f.source.scanManagementPapers = async (r) => {
        if (++calls === 2) f.papers[0]!.article = { title: "Changed" };
        return read(r);
      };
    }
    await assert.rejects(f.plans.preview(input));
    assert.equal(f.writes, 0);
  }
});
test("account, permission, target drift and session switches after preview dispatch nothing", async () => {
  for (const fault of ["account", "permission", "drift", "session"]) {
    const f = fixture(),
      p = await f.plans.preview(input),
      dir = await directory();
    if (fault === "account") f.access.accountId = "other-account";
    if (fault === "permission") f.access.capabilities.deleteLists = false;
    if (fault === "drift") f.lists[0]!.name = "changed";
    if (fault === "session") f.source.sessionGeneration++;
    try {
      const r = (await f.plans.confirm(p.planToken, "apply", dir)) as { status: string };
      assert.equal(r.status, "blocked");
    } catch (e) {
      assert.equal(fault, "session");
    }
    assert.equal(f.writes, 0);
  }
});
test("lost deletion acknowledgment remains unknown even when absent; never redispatches", async () => {
  const f = fixture(),
    dir = await directory(),
    remove = f.source.deleteManagementList;
  f.source.deleteManagementList = async (l, id) => {
    await remove(l, id);
    throw new ReadCubeError("network_error");
  };
  const p = await f.plans.preview(input),
    r = (await f.plans.confirm(p.planToken, "apply", dir)) as { status: string; journalPath: string };
  assert.equal(r.status, "outcome-unknown");
  assert.deepEqual(await f.plans.confirm(p.planToken, "apply", dir), r);
  assert.equal(f.writes, 1);
  assert.equal((await new ListManagementPlans(f.source).reconcile(r.journalPath)).status, "matches-expected");
  await assert.rejects(f.plans.preview(input), /reconciliation/);
  assert.equal(f.writes, 1);
});
test("concurrent confirmation permits exactly one dispatch", async () => {
  const f = fixture(),
    p = await f.plans.preview(input),
    dir = await directory();
  const r = await Promise.allSettled([
    f.plans.confirm(p.planToken, "apply", dir),
    f.plans.confirm(p.planToken, "apply", dir),
  ]);
  assert.equal(r.filter((v) => v.status === "fulfilled").length, 1);
  assert.equal(f.writes, 1);
});
test("flatten previews explicit parents and preserves memberships", async () => {
  const f = fixture();
  f.lists[0]!.parent_id = "other";
  const before = structuredClone(f.papers),
    p = await f.plans.preview({
      ...input,
      action: { kind: "reparent-lists", mappings: [{ listId: "empty", parentId: null }] },
    });
  const r = (await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string };
  assert.equal(r.status, "verified");
  assert.equal(f.lists[0]!.parent_id, null);
  assert.deepEqual(f.papers, before);
});
test("reorganization orders transitions without creating transient cycles", async () => {
  const f = fixture();
  f.lists[1]!.parent_id = "empty";
  const p = await f.plans.preview({
    ...input,
    action: {
      kind: "reparent-lists",
      mappings: [
        { listId: "empty", parentId: "other" },
        { listId: "other", parentId: null },
      ],
    },
  });
  assert.deepEqual(
    p.steps.map((s) => s.listId),
    ["other", "empty"],
  );
  assert.equal(
    ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
});
test("cycles, missing parents, duplicate mappings and sibling name collisions are rejected", async () => {
  for (const mappings of [
    [{ listId: "empty", parentId: "empty" }],
    [{ listId: "empty", parentId: "missing" }],
    [
      { listId: "empty", parentId: null },
      { listId: "empty", parentId: "other" },
    ],
  ]) {
    const f = fixture();
    await assert.rejects(f.plans.preview({ ...input, action: { kind: "reparent-lists", mappings } }));
    assert.equal(f.writes, 0);
  }
  const f = fixture();
  f.lists[0]!.name = "Other";
  await assert.rejects(
    f.plans.preview({ ...input, action: { kind: "reparent-lists", mappings: [{ listId: "empty", parentId: null }] } }),
    /name_collision/,
  );
});
test("partial reparent failure stops later items and reports exact unattempted IDs", async () => {
  const f = fixture();
  f.lists.push({
    id: "third",
    name: "Third",
    collection_id: "library",
    deleted: false,
    parent_id: null,
    public_id: null,
  });
  const reparent = f.source.reparentOrganizationList;
  f.source.reparentOrganizationList = async (l, id, parent) => {
    await reparent(l, id, parent);
    throw new ReadCubeError("lost_ack");
  };
  const p = await f.plans.preview({
    ...input,
    action: {
      kind: "reparent-lists",
      mappings: [
        { listId: "empty", parentId: "other" },
        { listId: "third", parentId: "other" },
      ],
    },
  });
  const r = (await f.plans.confirm(p.planToken, "apply", await directory())) as {
    status: string;
    attemptedIds: string[];
    unattemptedIds: string[];
  };
  assert.equal(r.status, "outcome-unknown");
  assert.deepEqual(r.attemptedIds, ["empty"]);
  assert.deepEqual(r.unattemptedIds, ["third"]);
  assert.equal(f.writes, 1);
});
