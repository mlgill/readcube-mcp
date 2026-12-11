import assert from "node:assert/strict";
import test from "node:test";
import { selectionBrowser, selectionFixture } from "./fixtures/selection-browser.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("bundled selection primitives compose without browser access, authentication or sending", async () => {
  const client = new Client({ name: "selection-protocol-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/index.js", import.meta.url).pathname],
  });
  const browser = await selectionBrowser();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  };
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    for (const name of [
      "get_browser_selection_reader",
      "get_selected_papers",
      "resolve_selected_papers",
      "format_paper_links",
    ]) {
      assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true, name);
    }
    const reader = await call("get_browser_selection_reader", {});
    assert.equal(reader.browserAccessPerformed, false);
    const metadata = {
      browserId: "browser-one",
      tabId: "tab-two",
      libraryId: "library-one",
      observedAt: "2026-10-07T12:00:00Z",
    };
    const snapshot = await browser.capture(
      reader.expression,
      await selectionFixture(),
      "https://app.readcube.com/library/library-one/smartlist/list-one",
      metadata,
    );
    const validated = await call("get_selected_papers", { snapshot });
    assert.equal(validated.complete, true);
    assert.equal(validated.snapshot.source.tabId, metadata.tabId);
    assert.deepEqual(
      validated.snapshot.rows.map((row: { title: string }) => row.title),
      ["First", "Second"],
    );
    const incomplete = await call("get_selected_papers", { snapshot: { ...snapshot, selectedCount: 5 } });
    assert.equal(incomplete.complete, false);
    const blocked = await client.callTool({
      name: "resolve_selected_papers",
      arguments: { selection: { ...snapshot, selectedCount: 5 }, pageSize: 100, maxPages: 50 },
    });
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked), /selection_resolution_requires_complete_selection/);
    const unauthenticated = await client.callTool({
      name: "resolve_selected_papers",
      arguments: { selection: snapshot, pageSize: 100, maxPages: 50 },
    });
    assert.equal(unauthenticated.isError, true);
    assert.match(JSON.stringify(unauthenticated), /authentication_required/);
    const formatted = await call("format_paper_links", {
      records: [{ libraryId: "library-one", paperId: "paper-one", title: "Example paper", doi: "10.1234/example" }],
    });
    assert.equal(formatted.content, "Example paper\nhttps://doi.org/10.1234/example");
    assert.equal(formatted.complete, true);
    assert.equal(formatted.provenance.metadataVerified, false);
  } finally {
    await client.close();
    await browser.close();
  }
});
