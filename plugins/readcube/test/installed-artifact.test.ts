import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("installed Codex entrypoint starts from its package without source, dependencies, or a local discovery service", async (t) => {
  const installed = await mkdtemp(join(tmpdir(), "readcube-installed-artifact-"));
  t.after(() => rm(installed, { recursive: true }));
  for (const entry of [".codex-mcp.json", "dist"]) {
    await cp(new URL(`../${entry}`, import.meta.url), join(installed, entry), { recursive: true });
  }
  const manifest = JSON.parse(await readFile(join(installed, ".codex-mcp.json"), "utf8"));
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const server = manifest.mcpServers.readcube;
  assert.equal(server.command, "node");
  assert.equal(server.cwd, ".");
  const client = new Client({ name: "installed-artifact-test", version: "1.0.0" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: server.args, cwd: installed }));
    assert.equal(client.getServerVersion()?.version, pkg.version);
    const result = await client.callTool({ name: "normalize_dois", arguments: { dois: ["10.1000/TEST"] } });
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result), /10.1000\/test/);
    assert.deepEqual((await readdir(installed)).sort(), [".codex-mcp.json", "dist"]);
  } finally {
    await client.close();
  }
});
