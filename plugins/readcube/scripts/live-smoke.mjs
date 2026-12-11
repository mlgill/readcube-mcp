// Explicit, unscheduled test of the built MCP. No library writes, credentials
// in arguments, raw service responses, or persistent session storage.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { isAbsolute } from "node:path";

const args = process.argv.slice(2);
if (args.length !== 9) {
  console.error(
    "Usage: node scripts/live-smoke.mjs <absolute-server-entrypoint> <1password-item-id> <1password-vault-id> <keychain-service-name> <library-id> <title-query> <file-sha256> <absolute-destination> <max-bytes>",
  );
  process.exit(2);
}
const [
  serverEntrypoint,
  onePasswordItemId,
  onePasswordVaultId,
  keychainServiceName,
  libraryId,
  query,
  fileSha256,
  destination,
  byteLimit,
] = args;
if (!isAbsolute(serverEntrypoint)) process.exit(2);
const maxBytes = Number(byteLimit);
if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) process.exit(2);
const client = new Client({ name: "readcube-live-smoke", version: "1.0.0" });
const fail = (code) => {
  const error = new Error();
  error.code = code;
  throw error;
};
async function call(name, parameters) {
  const result = await client.callTool({ name, arguments: parameters });
  const text = result.content?.find((block) => block.type === "text")?.text;
  if (typeof text !== "string") fail("missing_tool_result");
  const data = JSON.parse(text);
  if (result.isError) {
    // Only server-defined codes and sanitized schema field paths are emitted.
    console.log(JSON.stringify({ step: name, error: data.error, fields: data.fields }));
    fail("mcp_step_failed");
  }
  return data;
}
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverEntrypoint] }));
  const status = await call("get_status", {});
  console.log(JSON.stringify({ version: status.version }));
  const connection = await call("connect_readcube", { onePasswordItemId, onePasswordVaultId, keychainServiceName });
  if (!connection.connected || !connection.libraries.some((library) => library.id === libraryId))
    fail("selected_library_unavailable");
  const lists = await call("list_lists", { libraryId });
  console.log(JSON.stringify({ connected: true, libraryCount: connection.libraries.length, listCount: lists.length }));
  let cursor = null;
  let complete = false;
  const matches = [];
  do {
    // Explicit live-test budgets, not hidden client defaults. Each call can scan
    // at most 500 records and reports continuation rather than false absence.
    const page = await call("search_papers", { libraryId, query, field: "title", pageSize: 100, maxPages: 5, cursor });
    matches.push(...page.papers);
    console.log(JSON.stringify({ scanned: page.scannedTotal, total: page.sourceTotal, complete: page.complete }));
    complete = page.complete;
    cursor = page.nextCursor;
    if (!complete && cursor === null) fail("incomplete_scan_without_cursor");
  } while (!complete);
  if (matches.length !== 1) fail("title_match_not_unique");
  const paper = await call("get_paper", { libraryId, paperId: matches[0].id });
  if (!paper.files.some((file) => file.sha256 === fileSha256)) fail("selected_file_unavailable");
  const download = await call("download_document", { libraryId, paperId: paper.id, fileSha256, destination, maxBytes });
  if (!download.sourceIntegrityVerified || !download.passedAvailableChecks) fail("download_not_verified");
  console.log(JSON.stringify({ verified: true, title: paper.article.title, download }));
  await call("disconnect_readcube", {});
} catch (error) {
  console.error(JSON.stringify({ error: error.code === "mcp_step_failed" ? error.code : "live_smoke_failed" }));
  process.exitCode = 1;
} finally {
  await client.close();
}
