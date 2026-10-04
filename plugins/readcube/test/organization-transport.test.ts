import assert from "node:assert/strict";
import test from "node:test";
import { ReadCubeClient, ReadCubeError } from "../src/readcube.js";
import { OrganizationPlans } from "../src/organization.js";

function fixture() {
  const state = {
    paper: { id: "p1", collection_id: "lib", deleted: false, article: { title: "Preserved" }, ext_ids: {}, custom_metadata: { publisher: "Preserved" },
      user_data: { rating: 2, notes: "Preserved note", tags: ["existing"] }, list_ids: ["old-list"], files: [] },
    lists: [{ id: "old-list", collection_id: "lib", name: "Old", deleted: false, parent_id: null, item_ids: [] as string[] }],
    writes: [] as Array<{ method: string; path: string; body: unknown }>, lostResponse: false,
  };
  const json = (body: unknown, headers: Record<string, string>) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", ...headers } });
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    assert.equal(options?.redirect, "manual");
    if (url.pathname === "/authentication/login") return json({ user: { id: "fixture" } }, { "Set-Cookie": "session=private; Domain=readcube.com; Path=/; Secure; HttpOnly" });
    assert.equal(new Headers(options?.headers).get("Cookie"), "session=private");
    if (url.pathname === "/collections") return json({ collections: [{ id: "lib", name: null, shared: false, status: "active" }] }, {});
    if (options?.method === "POST" || options?.method === "PATCH") {
      assert.equal(url.origin, "https://sync.readcube.com");
      const body = JSON.parse(String(options.body));
      state.writes.push({ method: options.method, path: url.pathname, body });
      if (url.pathname.endsWith("/add_tags")) state.paper.user_data.tags.push(...body.tags);
      else if (url.pathname.endsWith("/set_tags")) state.paper.user_data.tags = body.tags;
      else if (url.pathname.endsWith("/remove_items")) state.paper.list_ids = state.paper.list_ids.filter(id => id !== url.pathname.split("/").at(-2));
      else if (url.pathname.endsWith("/add_items")) state.paper.list_ids.push("new-list");
      else if (url.pathname.endsWith("/lists")) state.lists.push({ id: "new-list", deleted: false, item_ids: [], ...body.list });
      else if (body.list) Object.assign(state.lists.find(list => list.id === body.list.id)!, body.list);
      else if (body.item.article || body.item.ext_ids || body.item.custom_metadata) {
        for (const group of ["article", "ext_ids", "custom_metadata"] as const) if (body.item[group]) Object.assign(state.paper[group], body.item[group]);
      }
      else state.paper.user_data.rating = body.item.user_data.rating;
      if (state.lostResponse) throw new Error("PRIVATE_WRITE_RESPONSE");
      return json(url.pathname.endsWith("/lists") ? { status: "ok", list: state.lists.at(-1) } : { status: "ok" }, {});
    }
    if (url.pathname.endsWith("/lists")) return json({ status: "ok", lists: state.lists }, {});
    return json({ status: "ok", item: state.paper }, {});
  };
  return { state, client: new ReadCubeClient(fetcher, async () => ({ email: "fixture@example.invalid", password: "private" })) };
}

test("organization wire contract uses narrow fixed-origin envelopes and independent readback", async () => {
  const { state, client } = fixture();
  await client.connect("fixture", "fixture");
  const plans = new OrganizationPlans(client);
  for (const action of [
    { kind: "create-list" as const, name: "New" },
    { kind: "add-list-items" as const, listId: "new-list", paperIds: ["p1"] },
    { kind: "add-tags" as const, paperId: "p1", tags: ["existing", "new"] },
    { kind: "set-rating" as const, paperId: "p1", rating: 4 },
    { kind: "repair-metadata" as const, paperId: "p1", fields: { title: "Repaired title" }, evidence: "Verified publisher title" },
  ]) {
    const preview = await plans.preview("lib", action);
    assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  }
  assert.deepEqual(state.writes, [
    { method: "POST", path: "/collections/lib/lists", body: { list: { collection_id: "lib", name: "New", parent_id: null } } },
    { method: "POST", path: "/collections/lib/lists/new-list/add_items", body: { item_ids: ["p1"] } },
    { method: "POST", path: "/collections/lib/items/p1/add_tags", body: { tags: ["new"] } },
    { method: "PATCH", path: "/collections/lib/items/p1", body: { item: { user_data: { rating: 4 } } } },
    { method: "PATCH", path: "/collections/lib/items/p1", body: { item: { article: { title: "Repaired title" } } } },
  ]);
  assert.equal(state.paper.user_data.notes, "Preserved note");
  assert.deepEqual(state.lists[0]!.item_ids, []);
});

test("nested list and separate metadata wire contracts patch only selected fields", async () => {
  const { state, client } = fixture();
  await client.connect("fixture", "fixture");
  const plans = new OrganizationPlans(client);
  const create = await plans.preview("lib", { kind: "create-list", name: "New" });
  assert.equal((await plans.confirm(create.planToken, "apply")).status, "verified");
  const nested = await plans.preview("lib", { kind: "reparent-list", listId: "new-list", parentId: "old-list" });
  assert.equal((await plans.confirm(nested.planToken, "apply")).status, "verified");
  const fields = { article: { year: "2026" }, ext_ids: { pmid: "12345" }, custom_metadata: { date: "2026-10-04", language: "en" } };
  const preview = await plans.preview("lib", { kind: "repair-record-fields", paperId: "p1", fields, evidence: "Synthetic fixture" });
  assert.equal((await plans.confirm(preview.planToken, "apply")).status, "verified");
  assert.deepEqual(state.writes.slice(1), [
    { method: "PATCH", path: "/collections/lib/lists/new-list", body: { list: { id: "new-list", collection_id: "lib", parent_id: "old-list" } } },
    { method: "PATCH", path: "/collections/lib/items/p1", body: { item: fields } },
  ]);
  assert.equal(state.paper.custom_metadata.publisher, "Preserved");
});

test("a committed write with lost network response is reconciled without another dispatch", async () => {
  const { state, client } = fixture();
  await client.connect("fixture", "fixture");
  const plans = new OrganizationPlans(client);
  const preview = await plans.preview("lib", { kind: "set-rating", paperId: "p1", rating: 3 });
  state.lostResponse = true;
  const result = await plans.confirm(preview.planToken, "apply");
  assert.equal(result.status, "verified");
  assert.equal(result.writeFailureReason, "network_error");
  assert.equal(state.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_WRITE_RESPONSE|session=private/);
});

test("invalid narrow transport arguments fail before a network mutation", async () => {
  const { state, client } = fixture();
  await client.connect("fixture", "fixture");
  for (const action of [client.createOrganizationList("lib", " "), client.addOrganizationListItems("lib", "old-list", []),
    client.addOrganizationTags("lib", "p1", [""]), client.setOrganizationRating("lib", "p1", 6),
    client.renameOrganizationList("lib", "old-list", " "), client.removeOrganizationListItems("lib", "old-list", []), client.setOrganizationTags("lib", "p1", [" "])]) {
    await assert.rejects(action, error => error instanceof ReadCubeError && error.code === "invalid_organization_action");
  }
  assert.deepEqual(state.writes, []);
});

test("list rename/removal and selected tag replacement use exact published transport bodies", async () => {
  const { client, state } = fixture(); await client.connect("fixture", "fixture");
  await client.renameOrganizationList("lib", "old-list", "Renamed");
  await client.removeOrganizationListItems("lib", "old-list", ["p1"]);
  await client.setOrganizationTags("lib", "p1", []);
  assert.deepEqual(state.writes, [
    { method: "PATCH", path: "/collections/lib/lists/old-list", body: { list: { id: "old-list", collection_id: "lib", name: "Renamed" } } },
    { method: "POST", path: "/collections/lib/lists/old-list/remove_items", body: { item_ids: ["p1"] } },
    { method: "POST", path: "/collections/lib/items/p1/set_tags", body: { tags: [] } },
  ]);
  assert.deepEqual(state.paper.list_ids, []); assert.deepEqual(state.paper.user_data.tags, []);
  assert.equal(state.paper.user_data.notes, "Preserved note");
});
