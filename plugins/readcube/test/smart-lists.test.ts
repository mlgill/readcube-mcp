import assert from "node:assert/strict";
import test from "node:test";
import { ReadCubeClient, ReadCubeError } from "../src/readcube.js";
import { SmartListPlans, smartListMembers } from "../src/smart-lists.js";
const input = {
  libraryId: "library",
  name: "Research",
  query: '(tag:"a" OR title:"b") AND year:>=2020',
  searchMode: null,
  sort: ["title,asc"],
  pageSize: 100,
  maxPages: 5,
};
const query = {
  libraryId: input.libraryId,
  query: input.query,
  searchMode: null,
  sort: input.sort,
  pageSize: 100,
  maxPages: 5,
};
const old = {
  id: "old",
  collection_id: "library",
  deleted: false,
  name: "Existing",
  query: "scRNA",
  sort: ["created,desc"],
};
function fixture() {
  let lists = [structuredClone(old)],
    writes = 0;
  const source = {
    sessionGeneration: 1,
    listSmartLists: async (_library: string) => structuredClone(lists),
    getSmartList: async (_library: string, id: string) => structuredClone(lists.find((l) => l.id === id)!),
    queryLibrary: async (_input: unknown) => ({
      papers: [],
      complete: true,
      total: 0,
      pagesScanned: 1,
      observationTime: "now",
    }),
    createSmartList: async (_library: string, value: typeof input) => {
      writes++;
      const created = {
        id: "new",
        collection_id: "library",
        deleted: false,
        name: value.name,
        query: value.query,
        sort: value.sort,
      };
      lists.push(created);
      return structuredClone(created);
    },
  };
  const client = source as unknown as ReadCubeClient;
  return {
    source,
    client,
    plans: new SmartListPlans(client),
    get writes() {
      return writes;
    },
    get lists() {
      return lists;
    },
  };
}
test("native query create/readback preserves old definitions and caches one write", async () => {
  const f = fixture();
  const preview = await f.plans.preview(input);
  assert.equal(f.writes, 0);
  const receipt = await f.plans.confirm(preview.planToken, "apply");
  assert.equal(receipt.status, "verified");
  assert.deepEqual(await f.plans.confirm(preview.planToken, "apply"), receipt);
  assert.equal(f.writes, 1);
  assert.deepEqual(f.lists[0], old);
});
test("duplicate names and incomplete query previews fail without writing", async () => {
  const f = fixture();
  await assert.rejects(f.plans.preview({ ...input, name: "existing" }), /smart_list_name_exists/);
  f.source.queryLibrary = async () => ({
    papers: [],
    complete: false,
    total: 10,
    pagesScanned: 1,
    observationTime: "now",
  });
  await assert.rejects(f.plans.preview(input), /smart_list_preview_incomplete/);
  assert.equal(f.writes, 0);
});
test("definition drift blocks dispatch", async () => {
  const f = fixture(),
    p = await f.plans.preview(input);
  f.lists[0]!.query = "changed";
  await assert.rejects(f.plans.confirm(p.planToken, "apply"), /smart_lists_changed/);
  assert.equal(f.writes, 0);
});
test("reconnect invalidates preview and cached receipts", async () => {
  const f = fixture(),
    p = await f.plans.preview(input);
  f.source.sessionGeneration++;
  await assert.rejects(f.plans.confirm(p.planToken, "apply"), /invalid_or_expired_plan/);
  assert.equal(f.writes, 0);
});
test("lost create acknowledgment reports candidate but never retries", async () => {
  const f = fixture(),
    create = f.source.createSmartList;
  f.source.createSmartList = async (l, i) => {
    await create(l, i);
    throw new ReadCubeError("network_error");
  };
  const p = await f.plans.preview(input),
    r = await f.plans.confirm(p.planToken, "apply");
  assert.equal(r.status, "outcome-unknown");
  assert.deepEqual(r.candidateIds, ["new"]);
  await f.plans.confirm(p.planToken, "apply");
  await assert.rejects(f.plans.preview(input), /requires_reconciliation/);
  assert.equal(f.writes, 1);
});
test("wrong query or changed existing definition makes create uncertain", async () => {
  for (const kind of ["query", "preserve"]) {
    const f = fixture(),
      create = f.source.createSmartList;
    f.source.createSmartList = async (l, i) => {
      const r = await create(l, i);
      if (kind === "query") {
        r.query = "wrong";
        f.lists[1]!.query = "wrong";
      } else f.lists[0]!.query = "wrong";
      return r;
    };
    const p = await f.plans.preview(input);
    assert.equal((await f.plans.confirm(p.planToken, "apply")).status, "outcome-unknown");
  }
});
test("smart members use saved query and mode and check definition again", async () => {
  const f = fixture();
  let calls = 0;
  f.source.queryLibrary = async (r) => {
    assert.equal((r as typeof query).query, "scRNA");
    assert.deepEqual((r as typeof query).sort, ["created,desc"]);
    calls++;
    return { papers: [], complete: true, total: 0, pagesScanned: 1, observationTime: "now" };
  };
  const result = await smartListMembers(f.client, {
    libraryId: "library",
    smartListId: "old",
    fallbackSort: ["title,asc"],
    pageSize: 100,
    maxPages: 5,
  });
  assert.equal(result.complete, true);
  assert.equal(calls, 2);
});

test("concurrent confirmation dispatches at most once", async () => {
  const f = fixture(),
    p = await f.plans.preview(input);
  const result = await Promise.allSettled([
    f.plans.confirm(p.planToken, "apply"),
    f.plans.confirm(p.planToken, "apply"),
  ]);
  assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(f.writes, 1);
});

test("transport passes query literally and paginates, allowing reused server scroll IDs", async () => {
  let count = 0;
  const literal = 'tag:"x&y" OR (year:[2020 TO *] AND NOT unread:true)';
  const client = new ReadCubeClient(
    async (url, options) => {
      const u = new URL(String(url));
      assert.equal(options?.redirect, "manual");
      if (u.pathname === "/authentication/login")
        return new Response(JSON.stringify({ user: { id: "u" } }), {
          headers: {
            "content-type": "application/json",
            "set-cookie": "session=secret; Domain=readcube.com; Path=/; Secure",
          },
        });
      if (u.pathname === "/collections") return Response.json({ collections: [] });
      assert.equal(u.searchParams.get("query"), literal);
      assert.equal(u.searchParams.get("search_mode"), "stemmed");
      count++;
      return Response.json({
        status: "ok",
        total: 3,
        scroll_id: "same",
        items: [
          {
            id: `p${count}`,
            collection_id: "library",
            deleted: false,
            article: {},
            ext_ids: {},
            user_data: {},
            list_ids: [],
            files: [],
          },
        ],
      });
    },
    async () => ({ email: "test", password: "secret" }),
  );
  await client.connect("item", "vault");
  const r = await client.queryLibrary({ ...query, query: literal, searchMode: "stemmed", pageSize: 1, maxPages: 3 });
  assert.equal(r.complete, true);
  assert.equal(r.papers.length, 3);
});
