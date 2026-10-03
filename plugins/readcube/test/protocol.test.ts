import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("standalone bundle exposes truthful status and read-only verification over MCP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-bundle-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const bundle = join(directory, "index.mjs");
  await copyFile(new URL("../dist/index.js", import.meta.url), bundle);
  const client = new Client({ name: "readcube-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bundle], cwd: directory });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 20);
    assert.equal(tools.tools.find(tool => tool.name === "preview_recommendations")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find(tool => tool.name === "preview_doi_import")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find(tool => tool.name === "confirm_doi_import")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find(tool => tool.name === "preview_organization_change")?.annotations?.readOnlyHint, true);
    assert.equal(tools.tools.find(tool => tool.name === "confirm_organization_change")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find(tool => tool.name === "patch_paper"), undefined);
    for (const name of ["get_paper", "search_papers", "list_papers", "list_lists", "list_libraries", "get_annotations", "list_documents"]) {
      assert.equal(tools.tools.find(tool => tool.name === name)?.annotations?.readOnlyHint, true);
    }
    assert.equal(tools.tools.find(tool => tool.name === "download_document")?.annotations?.readOnlyHint, false);
    assert.equal(tools.tools.find(tool => tool.name === "export_paper_bundle")?.annotations?.readOnlyHint, false);
    const status = await client.callTool({ name: "get_status", arguments: {} });
    const statusText = JSON.stringify(status);
    assert.match(statusText, /0\.6\.0/);
    assert.match(statusText, /Unofficial ReadCube web services/);
    const unauthenticated = await client.callTool({ name: "list_libraries", arguments: {} });
    assert.equal(unauthenticated.isError, true);
    assert.match(JSON.stringify(unauthenticated), /authentication_required/);
    const path = join(directory, "download.pdf");
    await writeFile(path, "<html>login</html>");
    const result = await client.callTool({ name: "verify_document_download", arguments: {
      path, expectedType: "pdf", expectedBytes: null, expectedSha256: null,
    } });
    const content = result.content as Array<{ type: string; text: string }>;
    assert.equal(JSON.parse(content[0]!.text).passedAvailableChecks, false);
    const missing = await client.callTool({ name: "verify_document_download", arguments: {
      path: join(directory, "missing"), expectedType: "pdf", expectedBytes: null, expectedSha256: null,
    } });
    assert.equal(missing.isError, true);
    assert.match(JSON.stringify(missing), /not_found/);
    const doi = await client.callTool({ name: "normalize_dois", arguments: { dois: ["10.1000/Test;"] } });
    assert.match(JSON.stringify(doi), /10.1000\/test;/);
  } finally {
    await client.close();
  }
});
