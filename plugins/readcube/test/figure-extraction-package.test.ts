import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
const execute = promisify(execFile);

test("figure CLI bundle starts without project dependencies and fails invalid invocations", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "readcube-figure-bundle-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "extract-figure.mjs");
  await copyFile(new URL("../dist/extract-figure.js", import.meta.url), script);
  assert.match(
    (await execute(process.execPath, [script, "--help"], { cwd: directory })).stdout,
    /one-based physical page/,
  );
  await assert.rejects(execute(process.execPath, [script], { cwd: directory }));
});
