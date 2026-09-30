import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

type Manifest = { name: string; version: string; description: string };

async function readJson(relativePath: string): Promise<Manifest> {
  return JSON.parse(await readFile(new URL(relativePath, import.meta.url), "utf8")) as Manifest;
}

test("Claude Code and Codex manifests describe the same plugin release", async () => {
  const claude = await readJson("../.claude-plugin/plugin.json");
  const codex = await readJson("../.codex-plugin/plugin.json");
  const pkg = await readJson("../package.json");

  assert.equal(codex.name, claude.name);
  assert.equal(codex.version, claude.version);
  assert.equal(codex.description, claude.description);
  assert.equal(pkg.version, claude.version);
});

type Marketplace = {
  name: string;
  plugins: Array<{ name: string; source: string | { path: string } }>;
};

test("Claude Code and Codex marketplaces list the same plugins", async () => {
  const claude = await readJson("../../../.claude-plugin/marketplace.json") as unknown as Marketplace;
  const codex = await readJson("../../../.agents/plugins/marketplace.json") as unknown as Marketplace;
  const entries = (marketplace: Marketplace) => marketplace.plugins
    .map((plugin) => [plugin.name, typeof plugin.source === "string" ? plugin.source : plugin.source.path])
    .sort();

  assert.equal(codex.name, claude.name);
  assert.deepEqual(entries(codex), entries(claude));
});
