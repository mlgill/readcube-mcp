import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index.js";

// A fake ReadCube service holding one library with one paper, in the shape the real service returns.
function fakeReadCube() {
  const paper = {
    id: "p1",
    collection_id: "lib",
    deleted: false,
    article: { title: "Synthetic paper" },
    ext_ids: {},
    custom_metadata: {},
    user_data: { rating: 2, notes: "Preserved note", tags: ["existing"] },
    list_ids: [],
    files: [],
  };
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", ...headers } });
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/authentication/login")
      return json(
        { user: { id: "account" } },
        { "Set-Cookie": "session=fixture; Domain=readcube.com; Path=/; Secure; HttpOnly" },
      );
    if (url.pathname === "/collections")
      return json({ collections: [{ id: "lib", name: "Fixture", shared: false, status: "active" }] });
    if (url.pathname === "/collections/lib")
      return json({ collection: { id: "lib", status: "active", user: { can_tag_item: true } } });
    if (options?.method === "POST") {
      const body = JSON.parse(String(options.body)) as { tags: string[] };
      writes.push({ method: options.method, path: url.pathname, body });
      if (url.pathname === "/collections/lib/items/p1/add_tags") paper.user_data.tags.push(...body.tags);
      if (url.pathname === "/collections/lib/items/p1/set_tags") paper.user_data.tags = [...body.tags];
      return json({ status: "ok", item: paper });
    }
    if (url.pathname === "/collections/lib/items")
      return json({ status: "ok", items: [paper], total: 1, scroll_id: null });
    if (url.pathname === "/collections/lib/items/p1") return json({ status: "ok", item: paper });
    throw new Error(`unexpected request ${url.pathname}`);
  };
  return {
    paper,
    writes,
    fetcher,
    credentials: async () => ({ email: "fixture@example.invalid", password: "fixture" }),
  };
}

test("an agent connects, finds a paper, adds a tag, merges two tags through a journaled confirm, and reconciles both receipts", async (t) => {
  const service = fakeReadCube();
  const journals = await mkdtemp(join(tmpdir(), "readcube-server-test-"));
  t.after(() => rm(journals, { recursive: true }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer(service.fetcher, service.credentials, journals).connect(serverTransport);
  const client = new Client({ name: "readcube-session-test", version: "1.0.0" });
  await client.connect(clientTransport);
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result)}`);
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };

  // get_status advertises a hand-maintained list; it must name exactly the registered tools.
  const registered = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual([...(await call("get_status", {})).implemented].sort(), registered);

  await call("connect_readcube", { onePasswordItemId: "a".repeat(26), onePasswordVaultId: "b".repeat(26) });
  assert.equal((await call("get_status", {})).connected, true);

  const found = await call("search_papers", {
    libraryId: "lib",
    pageSize: 10,
    maxPages: 1,
    cursor: null,
    query: "synthetic",
    field: "title",
  });
  assert.deepEqual(
    found.papers.map((paper: { id: string }) => paper.id),
    ["p1"],
  );

  const preview = await call("preview_organization_change", {
    libraryId: "lib",
    action: { kind: "add-tags", paperId: "p1", tags: ["reviewed"] },
  });
  assert.equal(service.writes.length, 0, "A preview must not change the library");

  const receipt = await call("confirm_organization_change", { planToken: preview.planToken, confirmation: "apply" });
  assert.equal(receipt.status, "verified");
  assert.deepEqual(service.writes, [
    { method: "POST", path: "/collections/lib/items/p1/add_tags", body: { tags: ["reviewed"] } },
  ]);
  assert.deepEqual(service.paper.user_data.tags, ["existing", "reviewed"]);

  const reconciled = await call("reconcile_organization_receipt", { receipt });
  assert.equal(reconciled.status, "matches-approved-result");
  assert.equal(service.writes.length, 1, "Reconciliation must not repeat the write");

  // Tag consolidation writes a durable journal; the server must put it in the directory it was given.
  const merge = await call("preview_tag_consolidation", {
    libraryId: "lib",
    pageSize: 10,
    maxPages: 1,
    mappings: [{ from: "existing", to: "reviewed" }],
    selectedPaperIds: ["p1"],
  });
  assert.equal(service.writes.length, 1, "A preview must not change the library");
  const merged = await call("confirm_tag_consolidation", { planToken: merge.planToken, confirmation: "apply" });
  assert.equal(merged.status, "verified");
  assert.deepEqual(service.paper.user_data.tags, ["reviewed"]);
  assert.equal(dirname(merged.journalPath), journals);
  assert.ok((await readdir(journals)).includes(`${merge.planToken}.jsonl`));

  const fromJournal = await call("reconcile_tag_consolidation", { journalPath: merged.journalPath, libraryId: "lib" });
  assert.deepEqual(fromJournal.outcomes, [{ paperId: "p1", status: "matches-expected" }]);
  assert.equal(service.writes.length, 2, "Reconciliation must not repeat the write");
});
