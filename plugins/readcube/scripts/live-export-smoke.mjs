// Explicit live export check. No credentials or annotation bodies in logs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const args = process.argv.slice(2);
if (args.length !== 10) {
  console.error(
    "Usage: node scripts/live-export-smoke.mjs <absolute-server> <item-id> <vault-id> <keychain-service-name> <library-id> <paper-id> <new-absolute-directory> <max-file-bytes> <max-total-download-bytes> <max-annotations>",
  );
  process.exit(2);
}
const [
  server,
  onePasswordItemId,
  onePasswordVaultId,
  keychainServiceName,
  libraryId,
  paperId,
  destination,
  perFile,
  total,
  annotationLimit,
] = args;
if (!isAbsolute(server) || !isAbsolute(destination)) process.exit(2);
const client = new Client({ name: "readcube-export-smoke", version: "1.0.0" });
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function call(name, parameters) {
  const result = await client.callTool({ name, arguments: parameters });
  const data = JSON.parse(result.content.find((block) => block.type === "text").text);
  if (result.isError) {
    console.log(JSON.stringify({ step: name, error: data.error, fields: data.fields }));
    throw Error("step_failed");
  }
  return data;
}
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }));
  const status = await call("get_status", {});
  await call("connect_readcube", { onePasswordItemId, onePasswordVaultId, keychainServiceName });
  const result = await call("export_paper_bundle", {
    libraryId,
    paperId,
    destination,
    maxFileBytes: Number(perFile),
    maxTotalDownloadBytes: Number(total),
    maxAnnotations: Number(annotationLimit),
    includeAnnotatedPdfs: true,
    renderStyle: "normalized-yellow-highlights-red-ink",
  });
  console.log(JSON.stringify({ version: status.version, ...result }));
  assert.equal(result.status, "complete");
  assert.ok(result.renderedAnnotationCount > 0);
  const bytes = await readFile(join(destination, "manifest.json"));
  assert.equal(hash(bytes), result.manifestSha256);
  const manifest = JSON.parse(bytes);
  for (const entry of manifest.entries) {
    assert.ok(!isAbsolute(entry.path) && !entry.path.split("/").includes(".."));
    const saved = await readFile(join(destination, entry.path));
    assert.equal(saved.length, entry.bytes);
    assert.equal(hash(saved), entry.sha256);
  }
  console.log(JSON.stringify({ independentlyVerifiedEntries: manifest.entries.length }));
  await call("disconnect_readcube", {});
} catch {
  console.error(JSON.stringify({ error: "live_export_smoke_failed" }));
  process.exitCode = 1;
} finally {
  await client.close();
}
