import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ListManagementPlans, type ListManagementSource } from "../src/list-management.js";
import { SmartListManagementPlans, type SmartListManagementSource } from "../src/smart-list-management.js";
import { ReadCubeError } from "../src/readcube.js";

async function fixture(t: TestContext, kind: "list" | "smart") {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "readcube-lifecycle-")));
  t.after(() => rm(directory, { recursive: true }));
  const lists = [
    {
      id: "target",
      collection_id: "library",
      name: "Before",
      deleted: false as const,
      parent_id: null as string | null,
      public_id: null,
      query: "tag:old",
      sort: ["title,asc"],
    },
    {
      id: "parent",
      collection_id: "library",
      name: "Parent",
      deleted: false as const,
      parent_id: null,
      public_id: null,
      query: "tag:parent",
      sort: ["title,asc"],
    },
  ];
  const papers = [
    {
      id: "paper",
      collection_id: "library",
      deleted: false as const,
      list_ids: [] as string[],
      article: { title: "Preserve" },
    },
  ];
  const controls = { writes: 0, readFailure: false, lostAck: false };
  const inventory = async () => {
    if (controls.readFailure) throw new ReadCubeError("read_failure");
    return { complete: true, lists: structuredClone(lists) };
  };
  const source: ListManagementSource & SmartListManagementSource = {
    sessionGeneration: 1,
    getManagementAccess: async () => ({
      accountId: "account",
      libraryId: "library",
      capabilities: {
        editLists: true,
        deleteLists: true,
        editSmartLists: true,
        deleteSmartLists: true,
        shareSmartLists: true,
      },
    }),
    readManagementLists: inventory,
    readManagementSmartLists: inventory,
    scanManagementPapers: async () => ({ complete: true, papers: structuredClone(papers) }),
    queryLibrary: async () => ({ complete: true, papers: structuredClone(papers) }),
    reparentOrganizationList: async (_library, id, parent) => {
      controls.writes++;
      lists.find((row) => row.id === id)!.parent_id = parent;
      if (controls.lostAck) throw new ReadCubeError("lost_ack");
    },
    patchManagementSmartList: async (_library, id, patch) => {
      controls.writes++;
      Object.assign(
        lists.find((row) => row.id === id)!,
        patch,
      );
      if (controls.lostAck) throw new ReadCubeError("lost_ack");
    },
    deleteManagementList: async () => {
      throw Error("out_of_scope");
    },
    deleteManagementSmartList: async () => {
      throw Error("out_of_scope");
    },
    shareManagementSmartList: async () => {
      throw Error("out_of_scope");
    },
  };
  const operations = () => {
    if (kind === "list") {
      const plans = new ListManagementPlans(source);
      return {
        preview: () =>
          plans.preview({
            libraryId: "library",
            pageSize: 100,
            maxPages: 10,
            action: { kind: "reparent-lists", mappings: [{ listId: "target", parentId: "parent" }] },
          }),
        confirm: (token: string) => plans.confirm(token, "apply", directory),
        clear: () => plans.clear(),
      };
    }
    const plans = new SmartListManagementPlans(source);
    return {
      preview: () =>
        plans.preview({
          libraryId: "library",
          pageSize: 100,
          maxPages: 10,
          fallbackSort: ["title,asc"],
          action: { kind: "edit-smart-list", smartListId: "target", patch: { name: "After" } },
        }),
      confirm: (token: string) => plans.confirm(token, "apply", directory),
      clear: () => plans.clear(),
    };
  };
  return { directory, source, lists, controls, operations, plans: operations() };
}
type Receipt = { status: string; journalPath: string | null; attempted?: boolean; attemptedIds?: string[] };

for (const kind of ["list", "smart"] as const) {
  test(`${kind}: a write with a lost acknowledgment or failed readback blocks every later plan for that target`, async (t) => {
    for (const fault of ["ack", "readback"] as const) {
      const f = await fixture(t, kind),
        preview = await f.plans.preview();
      f.controls.lostAck = fault === "ack";
      if (fault === "readback") {
        const scan = f.source.scanManagementPapers;
        f.source.scanManagementPapers = async (request) => {
          if (f.controls.writes) throw new ReadCubeError("readback_failure");
          return scan(request);
        };
      }
      assert.equal(((await f.plans.confirm(preview.planToken)) as Receipt).status, "outcome-unknown");
      f.plans.clear();
      await assert.rejects(f.plans.preview(), /management_reconciliation_required/);
      // Restore read access, then prove a new owner is still constrained by
      // the durable target instead of relying only on the in-memory guard.
      f.source.scanManagementPapers = async () => ({ complete: true, papers: [] });
      f.lists[0]!.parent_id = null;
      f.lists[0]!.name = "Before";
      const restarted = f.operations(),
        fresh = await restarted.preview();
      const receipt = (await restarted.confirm(fresh.planToken)) as Receipt;
      assert.equal(receipt.status, "blocked");
      assert.equal(f.controls.writes, 1);
    }
  });
}
