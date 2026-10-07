import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableJournal } from "../src/durable-journal.js";
import { ListManagementPlans, type ListManagementSource } from "../src/list-management.js";
import { SmartListManagementPlans, type SmartListManagementSource } from "../src/smart-list-management.js";
import { ReadCubeError } from "../src/readcube.js";

async function fixture(t: TestContext, kind: "list" | "smart") {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "readcube-lifecycle-")));
  t.after(() => rm(directory, { recursive: true }));
  const lists = [
    { id: "target", collection_id: "library", name: "Before", deleted: false as const, parent_id: null as string | null, public_id: null, query: "tag:old", sort: ["title,asc"] },
    { id: "parent", collection_id: "library", name: "Parent", deleted: false as const, parent_id: null, public_id: null, query: "tag:parent", sort: ["title,asc"] },
  ];
  const papers = [{ id: "paper", collection_id: "library", deleted: false as const, list_ids: [] as string[], article: { title: "Preserve" } }];
  const controls = { writes: 0, readFailure: false, lostAck: false };
  const inventory = async () => { if (controls.readFailure) throw new ReadCubeError("read_failure"); return { complete: true, lists: structuredClone(lists) }; };
  const source: ListManagementSource & SmartListManagementSource = {
    sessionGeneration: 1,
    getManagementAccess: async () => ({ accountId: "account", libraryId: "library", capabilities: { editLists: true, deleteLists: true, editSmartLists: true, deleteSmartLists: true, shareSmartLists: true } }),
    readManagementLists: inventory, readManagementSmartLists: inventory,
    scanManagementPapers: async () => ({ complete: true, papers: structuredClone(papers) }),
    queryLibrary: async () => ({ complete: true, papers: structuredClone(papers) }),
    reparentOrganizationList: async (_library, id, parent) => { controls.writes++; lists.find(row => row.id === id)!.parent_id = parent; if (controls.lostAck) throw new ReadCubeError("lost_ack"); },
    patchManagementSmartList: async (_library, id, patch) => { controls.writes++; Object.assign(lists.find(row => row.id === id)!, patch); if (controls.lostAck) throw new ReadCubeError("lost_ack"); },
    deleteManagementList: async () => { throw Error("out_of_scope"); },
    deleteManagementSmartList: async () => { throw Error("out_of_scope"); },
    shareManagementSmartList: async () => { throw Error("out_of_scope"); },
  };
  const operations = () => {
    if (kind === "list") {
      const plans = new ListManagementPlans(source);
      return { preview: () => plans.preview({ libraryId: "library", pageSize: 100, maxPages: 10, action: { kind: "reparent-lists", mappings: [{ listId: "target", parentId: "parent" }] } }), confirm: (token: string) => plans.confirm(token, "apply", directory), clear: () => plans.clear() };
    }
    const plans = new SmartListManagementPlans(source);
    return { preview: () => plans.preview({ libraryId: "library", pageSize: 100, maxPages: 10, fallbackSort: ["title,asc"], action: { kind: "edit-smart-list", smartListId: "target", patch: { name: "After" } } }), confirm: (token: string) => plans.confirm(token, "apply", directory), clear: () => plans.clear() };
  };
  return { directory, source, lists, controls, operations, plans: operations() };
}
type Receipt = { status: string; journalPath: string | null; attempted?: boolean; attemptedIds?: string[] };

for (const kind of ["list", "smart"] as const) {
  test(`${kind}: failed preflight releases temporary reservation before and after clear`, async t => {
    const f = await fixture(t, kind);
    for (const clear of [false, true]) {
      const preview = await f.plans.preview();
      f.lists[1]!.name += " changed";
      const receipt = await f.plans.confirm(preview.planToken) as Receipt;
      assert.equal(receipt.status, "blocked"); assert.equal(receipt.journalPath, null); assert.equal(f.controls.writes, 0);
      if (clear) f.plans.clear();
      await f.plans.preview();
    }
    const fresh = await f.plans.preview();
    assert.equal((await f.plans.confirm(fresh.planToken) as Receipt).status, "verified");
    assert.equal(f.controls.writes, 1);
  });

  test(`${kind}: no-attempt drift after durable reservation releases journal targets`, async t => {
    const f = await fixture(t, kind), preview = await f.plans.preview();
    const reserve = DurableJournal.reserve;
    const mock = t.mock.method(DurableJournal, "reserve", async (...args: Parameters<typeof reserve>) => {
      const journal = await reserve(...args); f.lists[1]!.name = "Drift after reservation"; return journal;
    });
    const receipt = await f.plans.confirm(preview.planToken) as Receipt;
    mock.mock.restore();
    assert.equal(receipt.status, "blocked"); assert.equal(f.controls.writes, 0); assert.ok(receipt.journalPath);
    const journal = await DurableJournal.read(receipt.journalPath);
    assert.deepEqual(journal.attempts, []);
    f.plans.clear();
    const fresh = await f.plans.preview();
    assert.equal((await f.plans.confirm(fresh.planToken) as Receipt).status, "verified");
  });

  test(`${kind}: clear/session change during preflight keeps overlap blocked until completion`, async t => {
    const f = await fixture(t, kind), preview = await f.plans.preview();
    const access = f.source.getManagementAccess;
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    f.source.getManagementAccess = async library => { enter(); await held; return access(library); };
    const running = f.plans.confirm(preview.planToken);
    await entered;
    f.plans.clear(); f.source.sessionGeneration++;
    await assert.rejects(f.plans.preview(), /management_reconciliation_required/);
    release();
    assert.equal((await running as Receipt).status, "blocked"); assert.equal(f.controls.writes, 0);
    f.source.getManagementAccess = access;
    const fresh = await f.plans.preview();
    assert.equal((await f.plans.confirm(fresh.planToken) as Receipt).status, "verified");
  });

  test(`${kind}: finish/close failures never strand no-attempt in-memory reservations`, async t => {
    for (const fault of ["finish", "close"] as const) {
      const f = await fixture(t, kind), preview = await f.plans.preview(), reserve = DurableJournal.reserve;
      const reserveMock = t.mock.method(DurableJournal, "reserve", async (...args: Parameters<typeof reserve>) => {
        const journal = await reserve(...args); f.lists[1]!.name = "Drift"; return journal;
      });
      const original = DurableJournal.prototype[fault];
      const faultMock = t.mock.method(DurableJournal.prototype, fault, async function(this: DurableJournal) {
        if (fault === "close") await (original as () => Promise<void>).call(this);
        throw new Error(`synthetic_${fault}_failure`);
      });
      await assert.rejects(f.plans.confirm(preview.planToken), new RegExp(`synthetic_${fault}_failure`));
      faultMock.mock.restore(); reserveMock.mock.restore();
      f.plans.clear();
      const fresh = await f.plans.preview();
      const receipt = await f.plans.confirm(fresh.planToken) as Receipt;
      // Failed finish retains durable uncertainty; close failure after a
      // completed no-attempt finish has no unresolved target to retain.
      assert.equal(receipt.status, fault === "finish" ? "blocked" : "verified");
      assert.equal(f.controls.writes, fault === "finish" ? 0 : 1);
    }
  });

  test(`${kind}: uncertain writes and failed journal finish survive clear and fresh owners`, async t => {
    for (const fault of ["ack", "readback", "finish"] as const) {
      const f = await fixture(t, kind), preview = await f.plans.preview();
      f.controls.lostAck = fault === "ack";
      if (fault === "readback") {
        const scan = f.source.scanManagementPapers;
        f.source.scanManagementPapers = async request => { if (f.controls.writes) throw new ReadCubeError("readback_failure"); return scan(request); };
      }
      const finishMock = fault === "finish" ? t.mock.method(DurableJournal.prototype, "finish", async () => { throw new Error("synthetic_finish_failure"); }) : null;
      if (finishMock) await assert.rejects(f.plans.confirm(preview.planToken), /synthetic_finish_failure/);
      else assert.equal((await f.plans.confirm(preview.planToken) as Receipt).status, "outcome-unknown");
      finishMock?.mock.restore();
      f.plans.clear();
      await assert.rejects(f.plans.preview(), /management_reconciliation_required/);
      // Restore read access, then prove a new owner is still constrained by
      // the durable target instead of relying only on the in-memory guard.
      f.source.scanManagementPapers = async () => ({ complete: true, papers: [] });
      f.lists[0]!.parent_id = null; f.lists[0]!.name = "Before";
      const restarted = f.operations(), fresh = await restarted.preview();
      const receipt = await restarted.confirm(fresh.planToken) as Receipt;
      assert.equal(receipt.status, "blocked");
      assert.equal(f.controls.writes, 1);
    }
  });

  test(`${kind}: session change inside final stable read or journal marking dispatches nothing`, async t => {
    for (const phase of ["read", "mark"] as const) {
      const f = await fixture(t, kind), preview = await f.plans.preview();
      const reserve = DurableJournal.reserve;
      const reserveMock = t.mock.method(DurableJournal, "reserve", async (...args: Parameters<typeof reserve>) => {
        const journal = await reserve(...args);
        if (phase === "read") {
          const scan = f.source.scanManagementPapers;
          let changed = false;
          f.source.scanManagementPapers = async request => { if (!changed) { changed = true; f.source.sessionGeneration++; } return scan(request); };
        }
        return journal;
      });
      const mark = DurableJournal.prototype.markAttempt;
      const markMock = phase === "mark" ? t.mock.method(DurableJournal.prototype, "markAttempt", async function(this: DurableJournal, ...args: Parameters<typeof mark>) {
        await mark.apply(this, args); f.source.sessionGeneration++;
      }) : null;
      const receipt = await f.plans.confirm(preview.planToken) as Receipt;
      markMock?.mock.restore(); reserveMock.mock.restore();
      assert.equal(receipt.status, "blocked"); assert.equal(f.controls.writes, 0);
      assert.ok(receipt.journalPath);
      assert.equal((await DurableJournal.read(receipt.journalPath)).attempts.length, phase === "mark" ? 1 : 0);
      f.plans.clear();
      const fresh = await f.plans.preview();
      assert.equal((await f.plans.confirm(fresh.planToken) as Receipt).status, phase === "mark" ? "blocked" : "verified");
    }
  });
}
