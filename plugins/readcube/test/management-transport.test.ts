import assert from "node:assert/strict";
import test from "node:test";
import { ReadCubeClient, ReadCubeError } from "../src/readcube.js";

const lib = "library-1";
const collection = { id: lib, name: "Test", shared: true, status: "active", public_id: null,
  user: { can_manage_list: true, can_manage_smartlist: true, can_publish_list: false, can_create_item: true, can_tag_item: true }, custom_fields: [] };
const list = { id: "list-1", collection_id: lib, name: "List", deleted: false, parent_id: null, public_id: null, item_ids: [] };
const smart = { id: "smart-1", collection_id: lib, name: "Smart", deleted: false, query: "tag:example", sort: ["title,asc"], public_id: null };
const paper = { id: "paper-1", collection_id: lib, deleted: false, article: { title: "Paper" }, ext_ids: {}, user_data: {}, list_ids: [], files: [] };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
type Handler = (url: URL, request: RequestInit) => Response | Promise<Response>;
function fixture(handler: Handler) {
  const writes: { method: string; url: URL; body: unknown }[] = [];
  const fetcher: typeof fetch = async (input, request) => {
    const url = new URL(String(input)); assert.equal(request?.redirect, "manual");
    if (url.pathname === "/authentication/login") return new Response(JSON.stringify({ user: { id: "account-1" } }), {
      headers: { "content-type": "application/json", "set-cookie": "session=PRIVATE; Domain=readcube.com; Path=/; Secure; HttpOnly" },
    });
    assert.equal(new Headers(request?.headers).get("cookie"), "session=PRIVATE");
    if (url.pathname === "/collections") return json({ collections: [collection] });
    if (request?.method && request.method !== "GET") writes.push({ method: request.method, url, body: request.body === undefined ? undefined : JSON.parse(String(request.body)) });
    return handler(url, request!);
  };
  return { client: new ReadCubeClient(fetcher, async () => ({ email: "fixture@example.invalid", password: "PRIVATE" })), writes };
}
const connect = (client: ReadCubeClient) => client.connect("item", "vault");
const code = (expected: string) => (e: unknown) => e instanceof ReadCubeError && e.code === expected;

test("management context reads explicit capabilities and never leaks unrelated user fields", async () => {
  const { client } = fixture(() => json({ collection: { ...collection, user: { ...collection.user, can_unknown: 1, secret: "PRIVATE", email: "PRIVATE" } } }));
  await connect(client);
  const result = await client.getManagementContext(lib);
  assert.equal(result.accountId, "account-1"); assert.equal(result.permissions.can_unknown, null);
  assert.equal(result.permissions.can_delete_item, undefined);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|secret|email/);
  assert.deepEqual((await client.getManagementAccess(lib)).capabilities, { editLists: true, deleteLists: true, editSmartLists: true, deleteSmartLists: true, shareSmartLists: false });
  assert.deepEqual(await client.assertTagWritePermission(lib), { accountId: "account-1", libraryId: lib });
  client.disconnect(); await assert.rejects(client.getManagementContext(lib), code("authentication_required"));
});

test("management scope, missing permissions, inactive libraries and HTTP failures fail closed", async () => {
  for (const [response, expected] of [
    [{ ...collection, id: "other" }, "record_identity_mismatch"],
    [{ ...collection, user: {} }, "tag_write_permission_unverified"],
    [{ ...collection, status: "archived" }, "tag_write_permission_unverified"],
  ] as const) {
    const { client, writes } = fixture(() => json({ collection: response })); await connect(client);
    await assert.rejects(client.assertTagWritePermission(lib), code(expected)); assert.equal(writes.length, 0);
  }
  const { client } = fixture(() => json({}, 403)); await connect(client);
  await assert.rejects(client.getManagementContext(lib), code("permission_denied"));
});

test("list inventory rejects duplicate IDs and inconsistent totals", async () => {
  for (const [lists, total, expected] of [[[list, list], 2, "duplicate_list_id"], [[list], 2, "incomplete_list_inventory"]] as const) {
    const { client } = fixture(() => json({ status: "ok", lists, total })); await connect(client);
    await assert.rejects(client.listLists(lib), code(expected));
  }
});

test("missing sharing state is preserved on exact detail reads", async () => {
  const { public_id, ...unknown } = list;
  const { client } = fixture(() => json({ status: "ok", list: unknown })); await connect(client);
  assert.equal((await client.getManagementList(lib, list.id)).public_id, undefined);
});

test("management whole-inventory contract accepts omitted display total but rejects pagination or unknown envelopes", async () => {
  for (const kind of ["lists", "smartlists"] as const) {
    const row = kind === "lists" ? list : smart;
    for (const marker of [{next_cursor:"next"},{has_more:true},{total:2}]) {
      const { client } = fixture(() => json({status:"ok",[kind]:[row],...marker})); await connect(client);
      await assert.rejects(kind === "lists" ? client.readManagementLists(lib) : client.readManagementSmartLists(lib));
    }
    const { client } = fixture(url => url.pathname.endsWith("/"+row.id) ? json({status:"ok",[kind === "lists" ? "list" : "smartlist"]:row}) : json({status:"ok",[kind]:[row]}));
    await connect(client); const result = kind === "lists" ? await client.readManagementLists(lib) : await client.readManagementSmartLists(lib);
    assert.equal(result.complete,true); assert.equal(result.lists.length,1); assert.match(result.completenessEvidence,/unpaginated/);
  }
});

test("smart rename/query patch and delete use exact documented target and envelopes", async () => {
  const { client, writes } = fixture((url, req) => json({ status: "ok", smartlist: req.method === "DELETE" ? { ...smart, deleted: true } : { ...smart, ...JSON.parse(String(req.body)).smartlist } }));
  await connect(client);
  const patch = { name: "Renamed", query: "tag:other", sort: ["created,desc"], search_mode: null };
  await client.patchManagementSmartList(lib, smart.id, patch);
  await client.deleteManagementSmartList(lib, smart.id);
  assert.equal(writes.length, 2); assert.equal(writes[0]!.url.pathname, "/collections/library-1/smartlists/smart-1");
  assert.equal(writes[0]!.method, "PATCH"); assert.deepEqual(writes[0]!.body, { smartlist: patch });
  assert.equal(writes[1]!.method, "DELETE"); assert.equal(writes[1]!.body, undefined);
});

test("ordinary delete and smart sharing use exact source-backed envelopes", async () => {
  const { client, writes } = fixture(url => url.pathname.endsWith("/list-1") ? json({ status: "ok", list: { ...list, deleted: true } }) : json({ status: "ok", object: { ...smart, public_id: "public-test" } }));
  await connect(client); await client.deleteManagementList(lib, list.id); await client.shareManagementSmartList(lib, smart.id, true);
  assert.equal(writes[0]!.url.pathname, "/collections/library-1/lists/list-1");
  assert.equal(writes[1]!.url.pathname, "/collections/library-1/enable_public");
  assert.equal(writes[1]!.url.search, "?type=smartlist&id=smart-1"); assert.deepEqual(writes[1]!.body, {});
});

test("wrong mutation target acknowledgement fails without retry", async () => {
  const { client, writes } = fixture(() => json({ status: "ok", smartlist: { ...smart, collection_id: "other-library" } }));
  await connect(client); await assert.rejects(client.patchManagementSmartList(lib, smart.id, { name: "X" }), code("management_response_identity_mismatch"));
  assert.equal(writes.length, 1);
});

test("metadata patch is narrow, never calls resolver and rejects unsupported properties", async () => {
  const { client, writes } = fixture((_url, request) => json({ status: "ok", item: { ...paper, ...JSON.parse(String(request.body)).item } })); await connect(client);
  const patch = { user_data: { star: true, color: "#00d127" }, ext_ids: { doi: "10.1000/fixed" }, custom_metadata: { project: "Example" } };
  await client.patchPaperManagement(lib, paper.id, patch);
  assert.equal(writes.length, 1); assert.equal(writes[0]!.url.pathname, "/collections/library-1/items/paper-1");
  assert.deepEqual(writes[0]!.body, { item: patch });
  await assert.rejects(client.patchPaperManagement(lib, paper.id, { ...patch, deleted: true } as never));
  await assert.rejects(client.patchPaperManagement(lib, paper.id, { user_data: { color: "#arbitrary" } }));
  assert.equal(writes.length, 1);
});

test("same-ID contradictory field, deletion, sharing and saved acknowledgments fail closed", async () => {
  const cases: { response: unknown; call: (client: ReadCubeClient) => Promise<unknown> }[] = [
    { response: { status: "ok", list }, call: c => c.deleteManagementList(lib, list.id) },
    { response: { status: "ok", smartlist: smart }, call: c => c.deleteManagementSmartList(lib, smart.id) },
    { response: { status: "ok", smartlist: smart }, call: c => c.patchManagementSmartList(lib, smart.id, { name: "New" }) },
    { response: { status: "ok", object: smart }, call: c => c.shareManagementSmartList(lib, smart.id, true) },
    { response: { status: "ok", item: paper }, call: c => c.patchPaperManagement(lib, paper.id, { user_data: { star: true } }) },
    { response: { status: "ok", saved: false, item: { ...paper, user_data: { star: true } } }, call: c => c.patchPaperManagement(lib, paper.id, { user_data: { star: true } }) },
    { response: { status: "ok", merged: true, item: { ...paper, user_data: { star: true } } }, call: c => c.patchPaperManagement(lib, paper.id, { user_data: { star: true } }) },
  ];
  for (const item of cases) { const { client, writes } = fixture(() => json(item.response)); await connect(client); await assert.rejects(item.call(client)); assert.equal(writes.length, 1); }
});

test("management tag set validates complete acknowledgement, unlike a status-only write", async () => {
  for (const returned of [{ ...paper, id: "wrong" }, { ...paper, user_data: { tags: ["old"] } }, undefined]) {
    const { client, writes } = fixture(() => json({ status: "ok", item: returned })); await connect(client);
    await assert.rejects(client.setManagementTags(lib, paper.id, ["new"])); assert.equal(writes.length, 1);
  }
  const { client, writes } = fixture(() => json({ status: "ok", item: { ...paper, user_data: { tags: ["new", "kept"] } } })); await connect(client);
  await client.setManagementTags(lib, paper.id, ["kept", "new"]);
  assert.deepEqual(writes[0]!.body, { tags: ["kept", "new"] });
});

test("cross-library copy has exactly one no-merge/no-resolve request and verified server identity", async () => {
  const copied = { ...paper, id:"new-id",collection_id:"destination",type:"item" };
  const { client,writes }=fixture(()=>json({result:[{saved:true,merged:null,object:copied}]}));await connect(client);
  assert.deepEqual(await client.copyCrossLibraryPaper(lib,paper.id,"destination"),{paperId:"new-id",paper:copied});
  assert.equal(writes.length,1);assert.equal(writes[0]!.url.pathname,"/collections/destination/bulk_single");
  assert.deepEqual(writes[0]!.body,{type:"item",action_name:"create_copy",data:[{data:{from_collection_id:lib,item_id:paper.id,copy_user_data:true,copy_files:"all",resolve:false,skip_resolve:true,merge:false}}]});
  const malformed={...copied,article:"invalid content"};
  const checkpointable=fixture(()=>json({result:[{saved:true,merged:null,object:malformed}]}));await connect(checkpointable.client);
  assert.deepEqual(await checkpointable.client.copyCrossLibraryPaper(lib,paper.id,"destination"),{paperId:"new-id",paper:malformed},"Exact identity reaches durable checkpoint before workflow rejects malformed content");
  for(const marker of [{saved:false},{saved:"true"},{merged:true},{merged:"false"},{status:"error"}]){
    const failed=fixture(()=>json({result:[{saved:true,merged:null,object:copied}],...marker}));await connect(failed.client);
    await assert.rejects(failed.client.copyCrossLibraryPaper(lib,paper.id,"destination"),code("copy_acknowledgment_conflict"));assert.equal(failed.writes.length,1);
  }
  for(const result of [[],[{saved:false,merged:null,object:copied}],[{saved:true,merged:true,object:copied}],[{saved:true,object:copied}],[{saved:true,merged:null,object:{...copied,collection_id:lib}}],[{saved:true,merged:null,object:{...copied,deleted:true}}]]){
    const f=fixture(()=>json({result}));await connect(f.client);await assert.rejects(f.client.copyCrossLibraryPaper(lib,paper.id,"destination"));assert.equal(f.writes.length,1);
  }
});

test("library setting transport never includes members or notification controls and checks exact acknowledgment",async()=>{
  const expected={name:"Renamed",description:"Description"};
  const {client,writes}=fixture(()=>json({collection:{...collection,...expected}}));await connect(client);
  await client.patchLibraryManagement(lib,expected);assert.equal(writes[0]!.url.hostname,"services.readcube.com");assert.deepEqual(writes[0]!.body,expected);
  await assert.rejects(client.patchLibraryManagement(lib,{...expected,send_email:true} as never));assert.equal(writes.length,1);
  const f=fixture(()=>json({collection}));await connect(f.client);await assert.rejects(f.client.patchLibraryManagement(lib,expected));
  for (const marker of [{saved:false},{saved:"true"},{merged:true},{merged:"false"}]) {
    for (const response of [{collection:{...collection,...expected},...marker},{collection:{...collection,...expected,...marker}}]) {
      const failed=fixture(()=>json(response));await connect(failed.client);
      await assert.rejects(failed.client.patchLibraryManagement(lib,expected),code("management_response_contradiction"));
      assert.equal(failed.writes.length,1);
    }
  }
});
