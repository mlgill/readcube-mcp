// Explicit network smoke test for the packaged MCP. No ReadCube session,
// discovery request, source crawl or library write is performed.
import assert from "node:assert/strict";
import { mkdtemp, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error(
    "Usage: node scripts/live-acquisition-smoke.mjs <absolute-server-entrypoint> <existing-private-output-directory>",
  );
  process.exit(2);
}
const [serverEntrypoint, outputRoot] = args;
if (!isAbsolute(serverEntrypoint) || !isAbsolute(outputRoot) || !(await stat(outputRoot)).isDirectory())
  process.exit(2);

const outputDirectory = await mkdtemp(join(outputRoot, "readcube-acquisition-smoke-"));
const destination = join(outputDirectory, "main.pdf");
const client = new Client({ name: "readcube-acquisition-smoke", version: "1.0.0" });
async function call(name, parameters) {
  const result = await client.callTool({ name, arguments: parameters });
  const text = result.content?.find((block) => block.type === "text")?.text;
  if (typeof text !== "string") throw new Error("missing_tool_result");
  const data = JSON.parse(text);
  if (result.isError) throw new Error(data.error ?? "mcp_step_failed");
  return data;
}

try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverEntrypoint] }));
  const status = await call("get_status", {});
  const preview = await call("preview_document_acquisition", {
    document: {
      path: destination,
      fileName: "main.pdf",
      maxBytes: 3000000,
      role: "primary",
      mediaType: "pdf",
      version: "preprint",
      sourceUrl: "https://arxiv.org/pdf/2602.11354",
      identity: {
        doi: "10.48550/arxiv.2602.11354",
        evidence: "Official arXiv title, identifier, and PDF identity inspected in a prior quality trial.",
        confirmed: true,
      },
    },
    sourceKind: "open-repository",
    approvedOrigins: ["https://arxiv.org"],
    maxRedirects: 2,
    expectedSha256: null,
    expectedBytes: null,
    checkedSources: [
      {
        url: "https://arxiv.org/abs/2602.11354",
        status: "checked",
        evidence: "Official article page and primary PDF inspected in a prior quality trial.",
      },
    ],
    supplementCoverage: "not-checked",
  });
  assert.equal(Object.hasOwn(preview.document, "libraryId"), false);
  assert.equal(Object.hasOwn(preview.document, "paperId"), false);
  assert.equal(preview.requiresConfirmation, true);
  const receipt = await call("confirm_document_acquisition", {
    planToken: preview.planToken,
    confirmation: "download",
  });
  assert.equal(receipt.status, "verified-local");
  assert.equal(receipt.libraryWritten, false);
  assert.equal(receipt.version, "preprint");
  assert.equal(receipt.path, destination);
  console.log(
    JSON.stringify({
      version: status.version,
      status: receipt.status,
      bytes: receipt.bytes,
      sha256: receipt.sha256,
      path: receipt.path,
      libraryWritten: receipt.libraryWritten,
    }),
  );
} catch {
  console.error(JSON.stringify({ error: "live_acquisition_smoke_failed", outputDirectory }));
  process.exitCode = 1;
} finally {
  await client.close();
}
