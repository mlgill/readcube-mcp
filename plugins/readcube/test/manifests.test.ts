import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

type Manifest = {
  name: string;
  version: string;
  description: string;
  repository?: string | { url: string; directory: string };
};

async function readJson(relativePath: string): Promise<Manifest> {
  return JSON.parse(await readFile(new URL(relativePath, import.meta.url), "utf8")) as Manifest;
}

test("Claude Code, Codex and Antigravity manifests describe the same plugin release", async () => {
  const claude = await readJson("../.claude-plugin/plugin.json");
  const codex = await readJson("../.codex-plugin/plugin.json");
  const antigravity = await readJson("../.antigravity-plugin/plugin.json");
  const pkg = await readJson("../package.json");

  assert.equal(codex.name, claude.name);
  assert.equal(codex.version, claude.version);
  assert.equal(codex.description, claude.description);
  assert.equal(antigravity.name, claude.name);
  assert.equal(antigravity.version, claude.version);
  assert.equal(pkg.version, claude.version);
  assert.equal(claude.repository, "https://github.com/mlgill/readcube-mcp");
  assert.equal(codex.repository, claude.repository);
  assert.deepEqual(pkg.repository, {
    type: "git",
    url: "git+https://github.com/mlgill/readcube-mcp.git",
    directory: "plugins/readcube",
  });
});
