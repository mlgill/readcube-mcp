import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("packaged standalone downloader starts from a directory with no project dependencies", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-cli-test-"));
  t.after(() => rm(directory, { recursive: true }));
  const bundle = join(directory, "acquire-document.js");
  await copyFile(new URL("../dist/acquire-document.js", import.meta.url), bundle);
  const result = spawnSync(process.execPath, [bundle, "--help"], { cwd: directory, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage:/);
});
