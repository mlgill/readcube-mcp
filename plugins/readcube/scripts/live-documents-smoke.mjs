// Explicit read-only live test. Secrets and annotation bodies are never logged.
import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args.length !== 10) {
  console.error(
    "Usage: node scripts/live-documents-smoke.mjs <absolute-server> <item-id> <vault-id> <keychain-service-name> <library-id> <annotated-paper-id> <freehand-paper-id> <supplement-sha256> <absolute-destination> <max-bytes>",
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
  freehandPaperId,
  fileSha256,
  destination,
  limit,
] = args;
const maxBytes = Number(limit);
if (!isAbsolute(server) || !isAbsolute(destination) || !Number.isSafeInteger(maxBytes) || maxBytes < 1) process.exit(2);
const client = new Client({ name: "readcube-documents-smoke", version: "1.0.0" });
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
  const documents = await call("list_documents", { libraryId, paperId });
  assert.equal(documents.documents.find((file) => file.sha256 === fileSha256)?.role, "supplement");
  const annotations = await call("get_annotations", { libraryId, paperId, fileSha256: null, maxAnnotations: 5000 });
  assert.equal(annotations.complete, true);
  assert.ok(annotations.returnedCount > 1);
  assert.ok(
    annotations.annotations.some((annotation) => typeof annotation.text === "string" && annotation.text.length > 0),
  );
  const partial = await call("get_annotations", { libraryId, paperId, fileSha256: null, maxAnnotations: 1 });
  assert.equal(partial.complete, false);
  assert.equal(partial.matchingCount, annotations.matchingCount);
  const drawings = await call("get_annotations", {
    libraryId,
    paperId: freehandPaperId,
    fileSha256: null,
    maxAnnotations: 5000,
  });
  assert.equal(drawings.complete, true);
  assert.ok(drawings.annotations.some((annotation) => annotation.type === "freehand" && annotation.paths.length > 0));
  for (const result of [annotations, drawings]) {
    for (const annotation of result.annotations) {
      for (const key of ["user_id", "user_name", "user_email", "createdby", "modifiedby"])
        assert.ok(!Object.hasOwn(annotation, key));
    }
  }
  const download = await call("download_document", { libraryId, paperId, fileSha256, destination, maxBytes });
  assert.equal(download.sourceIntegrityVerified, true);
  assert.equal(download.isPrimary, false);
  console.log(
    JSON.stringify({
      version: status.version,
      documents: documents.documents.length,
      annotationCount: annotations.returnedCount,
      drawingPaperAnnotationCount: drawings.returnedCount,
      freehandCount: drawings.annotations.filter((annotation) => annotation.type === "freehand").length,
      truncationVerified: true,
      ownershipExcluded: true,
      supplementBytes: download.bytes,
      supplementVerified: true,
    }),
  );
  await call("disconnect_readcube", {});
} catch {
  console.error(JSON.stringify({ error: "live_documents_smoke_failed" }));
  process.exitCode = 1;
} finally {
  await client.close();
}
