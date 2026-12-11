import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, chmod, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SmartListManagementPlans,
  type SmartListManagementSource,
  type ManagedSmartList,
} from "../src/smart-list-management.js";
import type { ManagementAccess, ManagementPaper } from "../src/list-management.js";
import { ReadCubeError } from "../src/readcube.js";

const input = {
  libraryId: "library",
  pageSize: 100,
  maxPages: 10,
  fallbackSort: ["title,asc"],
  action: {
    kind: "edit-smart-list" as const,
    smartListId: "target",
    patch: { name: "Renamed", query: "tag:new", sort: ["created,desc"], search_mode: "stemmed" },
  },
};
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "readcube-smart-management-"));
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
  let lists: ManagedSmartList[] = [
    {
      id: "target",
      collection_id: "library",
      name: "Research",
      deleted: false,
      query: "tag:old",
      sort: ["title,asc"],
      search_mode: null,
      public_id: null,
      created: "before",
      modified: "before",
    },
    {
      id: "other",
      collection_id: "library",
      name: "Other",
      deleted: false,
      query: "journal:nature",
      sort: ["year,desc"],
      public_id: null,
    },
  ];
  const papers: ManagementPaper[] = [
    {
      id: "paper",
      collection_id: "library",
      deleted: false,
      list_ids: ["ordinary"],
      article: { title: "Keep" },
      user_data: { tags: ["old", "new"] },
      files: [{ sha256: "abc" }],
      custom_metadata: { opaque: "preserved" },
    },
  ];
  let writes = 0,
    complete = true;
  const source: SmartListManagementSource = {
    sessionGeneration: 1,
    getManagementAccess: async () => structuredClone(access),
    readManagementSmartLists: async () => ({ complete, lists: structuredClone(lists) }),
    scanManagementPapers: async () => ({ complete, papers: structuredClone(papers) }),
    queryLibrary: async () => ({ complete, papers: structuredClone(papers) }),
    patchManagementSmartList: async (l, id, patch) => {
      assert.equal(l, "library");
      writes++;
      Object.assign(
        lists.find((v) => v.id === id)!,
        patch,
        { modified: "after" },
      );
    },
    deleteManagementSmartList: async (l, id) => {
      assert.equal(l, "library");
      writes++;
      lists = lists.filter((v) => v.id !== id);
    },
    shareManagementSmartList: async (l, id, enabled) => {
      assert.equal(l, "library");
      writes++;
      lists.find((v) => v.id === id)!.public_id = enabled ? "provider-public-id" : null;
    },
  };
  return {
    source,
    access,
    papers,
    plans: new SmartListManagementPlans(source),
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
test("edit binds native query/mode/sort, preserves unrelated state and durably reconciles", async () => {
  const f = fixture(),
    queries: unknown[] = [];
  const query = f.source.queryLibrary;
  f.source.queryLibrary = async (r) => {
    queries.push(r);
    return query(r);
  };
  const p = await f.plans.preview(input),
    dir = await directory();
  assert.equal(f.writes, 0);
  assert.ok(queries.some((q) => (q as { searchMode: string }).searchMode === "stemmed"));
  const r = (await f.plans.confirm(p.planToken, "apply", dir)) as { status: string; journalPath: string };
  assert.equal(r.status, "verified");
  assert.equal(f.lists[0]!.query, "tag:new");
  assert.equal(f.writes, 1);
  assert.deepEqual(await f.plans.confirm(p.planToken, "apply", dir), r);
  assert.equal(f.writes, 1);
  const restarted = new SmartListManagementPlans(f.source);
  assert.equal((await restarted.reconcile(r.journalPath)).status, "matches-expected");
  await assert.rejects(restarted.confirm(p.planToken, "apply", dir), /invalid_or_expired/);
});
test("rename-only preserves rule, sort and mode; null search mode is explicit", async () => {
  const f = fixture();
  const p = await f.plans.preview({
    ...input,
    action: { kind: "edit-smart-list", smartListId: "target", patch: { name: "Name only" } },
  });
  assert.equal(
    ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.equal(f.lists[0]!.query, "tag:old");
  assert.deepEqual(f.lists[0]!.sort, ["title,asc"]);
  assert.equal(f.lists[0]!.search_mode, null);
  f.lists[0]!.search_mode = "stemmed";
  const p2 = await f.plans.preview({
    ...input,
    action: { kind: "edit-smart-list", smartListId: "target", patch: { search_mode: null } },
  });
  assert.equal(
    ((await f.plans.confirm(p2.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.equal(f.lists[0]!.search_mode, null);
});
test("smart deletion removes only definition, not matching papers or ordinary memberships", async () => {
  const f = fixture(),
    before = structuredClone(f.papers),
    p = await f.plans.preview({ ...input, action: { kind: "delete-smart-list", smartListId: "target" } });
  assert.equal(
    ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.deepEqual(f.papers, before);
  assert.equal(f.lists.length, 1);
});
test("public sharing is separate preview with exposure warning and explicit capability", async () => {
  const f = fixture(),
    p = await f.plans.preview({ ...input, action: { kind: "share-smart-list", smartListId: "target", enabled: true } });
  assert.equal(p.externalExposure, true);
  assert.equal(p.expectedPublicState, "provider-assigned-public-id");
  assert.equal(
    ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.equal(f.lists[0]!.public_id, "provider-public-id");
  const off = await f.plans.preview({
    ...input,
    action: { kind: "share-smart-list", smartListId: "target", enabled: false },
  });
  assert.equal(
    ((await f.plans.confirm(off.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.equal(f.lists[0]!.public_id, null);
});
test("unknown permission, incomplete inventory or query and duplicate IDs fail closed", async () => {
  for (const fault of ["permission", "partial", "query", "duplicate", "identity"]) {
    const f = fixture();
    if (fault === "permission") f.access.capabilities.editSmartLists = null;
    if (fault === "sharing") delete (f.lists[0] as Partial<ManagedSmartList>).public_id;
    if (fault === "partial") f.complete = false;
    if (fault === "query") f.source.queryLibrary = async () => ({ complete: false, papers: [] });
    if (fault === "duplicate") f.lists.push(structuredClone(f.lists[0]!));
    if (fault === "identity") f.lists[0]!.collection_id = "wrong";
    await assert.rejects(f.plans.preview(input));
    assert.equal(f.writes, 0);
  }
});
test("unknown sharing state is preserved by editing but blocks deletion and sharing", async () => {
  const f = fixture();
  delete f.lists[0]!.public_id;
  const p = await f.plans.preview(input);
  assert.equal(
    ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
    "verified",
  );
  assert.equal("public_id" in f.lists[0]!, false);
  await assert.rejects(
    f.plans.preview({ ...input, action: { kind: "delete-smart-list", smartListId: "target" } }),
    /shared_list_delete/,
  );
  await assert.rejects(
    f.plans.preview({ ...input, action: { kind: "share-smart-list", smartListId: "target", enabled: true } }),
    /public_state_unknown/,
  );
});
test("name collision and shared deletion are rejected before dispatch", async () => {
  const f = fixture();
  await assert.rejects(
    f.plans.preview({ ...input, action: { ...input.action, patch: { name: "OTHER" } } }),
    /name_collision/,
  );
  f.lists[0]!.public_id = "public";
  await assert.rejects(
    f.plans.preview({ ...input, action: { kind: "delete-smart-list", smartListId: "target" } }),
    /shared_list_delete/,
  );
  assert.equal(f.writes, 0);
});
test("changed access, definition, query members or session blocks existing preview", async () => {
  for (const fault of ["account", "permission", "definition", "members", "session"]) {
    const f = fixture(),
      p = await f.plans.preview(input);
    if (fault === "account") f.access.accountId = "other";
    if (fault === "permission") f.access.capabilities.editSmartLists = false;
    if (fault === "definition") f.lists[0]!.query = "changed";
    if (fault === "members") f.source.queryLibrary = async () => ({ complete: true, papers: [] });
    if (fault === "session") f.source.sessionGeneration++;
    try {
      assert.equal(
        ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
        "blocked",
      );
    } catch {
      assert.equal(fault, "session");
    }
    assert.equal(f.writes, 0);
  }
});
test("lost acknowledgment never retries even with matching current definition", async () => {
  const f = fixture(),
    update = f.source.patchManagementSmartList;
  f.source.patchManagementSmartList = async (l, id, patch) => {
    await update(l, id, patch);
    throw new ReadCubeError("lost_ack");
  };
  const p = await f.plans.preview(input),
    dir = await directory(),
    r = (await f.plans.confirm(p.planToken, "apply", dir)) as { status: string; journalPath: string };
  assert.equal(r.status, "outcome-unknown");
  assert.deepEqual(await f.plans.confirm(p.planToken, "apply", dir), r);
  assert.equal(f.writes, 1);
  const restarted = new SmartListManagementPlans(f.source);
  assert.equal((await restarted.reconcile(r.journalPath)).status, "matches-expected");
  const newer = await restarted.preview({ ...input, action: { ...input.action, patch: { name: "New attempt" } } });
  assert.equal(((await restarted.confirm(newer.planToken, "apply", dir)) as { status: string }).status, "blocked");
  assert.equal(f.writes, 1);
});
test("concurrent confirmations dispatch at most once", async () => {
  const f = fixture(),
    p = await f.plans.preview(input),
    dir = await directory();
  const results = await Promise.allSettled([
    f.plans.confirm(p.planToken, "apply", dir),
    f.plans.confirm(p.planToken, "apply", dir),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(f.writes, 1);
});
test("unrelated definition or paper metadata loss is uncertain", async () => {
  for (const fault of ["definition", "paper"]) {
    const f = fixture(),
      update = f.source.patchManagementSmartList;
    f.source.patchManagementSmartList = async (l, id, patch) => {
      await update(l, id, patch);
      if (fault === "definition") f.lists[1]!.query = "changed";
      else delete f.papers[0]!.custom_metadata;
    };
    const p = await f.plans.preview(input);
    assert.equal(
      ((await f.plans.confirm(p.planToken, "apply", await directory())) as { status: string }).status,
      "outcome-unknown",
    );
  }
});
test("no-op sharing does not send notification or mutate and remains repeatable", async () => {
  const f = fixture(),
    dir = await directory();
  for (let i = 0; i < 2; i++) {
    const p = await f.plans.preview({
      ...input,
      action: { kind: "share-smart-list", smartListId: "target", enabled: false },
    });
    assert.equal(p.noop, true);
    assert.equal(((await f.plans.confirm(p.planToken, "apply", dir)) as { status: string }).status, "verified");
  }
  assert.equal(f.writes, 0);
});
