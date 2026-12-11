// Explicit manual acceptance. No scheduler, retry, delete, or paper mutation.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFile, writeFile, lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
const [entrypoint, itemId, vaultId, keychainServiceName, requestPath, receiptPath, mode] = process.argv.slice(2);
if (
  process.argv.length !== 9 ||
  ![entrypoint, requestPath, receiptPath].every(isAbsolute) ||
  !["preview", "apply", "verify"].includes(mode)
) {
  console.error(
    "Usage: node live-smart-lists.mjs <absolute-server> <item-id> <vault-id> <keychain-service-name> <absolute-request-json> <new-absolute-receipt-json> <preview|apply|verify>",
  );
  process.exit(2);
}
try {
  await lstat(receiptPath);
  throw new Error("exists");
} catch (e) {
  if (e.code !== "ENOENT") throw new Error("receipt_path_must_be_new");
}
const requests = JSON.parse(await readFile(requestPath, "utf8"));
if (!Array.isArray(requests) || requests.length < 1) throw new Error("requests_required");
const client = new Client({ name: "smart-list-acceptance", version: "1.0.0" });
const results = [];
const journal = await open(receiptPath + ".journal.jsonl", "wx", 0o600);
async function record(value) {
  await journal.writeFile(JSON.stringify(value) + "\n");
  await journal.sync();
}
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const data = JSON.parse(result.content.find((b) => b.type === "text").text);
  if (result.isError) throw new Error(data.error);
  return data;
}
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entrypoint] }));
  const status = await call("get_status", {});
  console.log(JSON.stringify({ version: status.version }));
  await call("connect_readcube", { onePasswordItemId: itemId, onePasswordVaultId: vaultId, keychainServiceName });
  for (const input of requests) {
    if (mode === "verify") {
      const lists = await call("list_smart_lists", { libraryId: input.libraryId });
      const list = lists.find((l) => l.name === input.name);
      if (!list || list.query !== input.query) throw new Error("definition_mismatch");
      const members = await call("get_smart_list_papers", {
        libraryId: input.libraryId,
        smartListId: list.id,
        fallbackSort: input.sort,
        pageSize: input.pageSize,
        maxPages: input.maxPages,
      });
      if (!members.complete) throw new Error("members_incomplete");
      results.push({ list, members });
      console.log(JSON.stringify({ name: input.name, verified: true, members: members.papers.length }));
    } else {
      const preview = await call("preview_smart_list", input);
      const result = { preview };
      results.push(result);
      console.log(JSON.stringify({ name: input.name, query: input.query, matches: preview.matches.papers.length }));
      if (mode === "apply") {
        await record({ stage: "before-dispatch", input, preview });
        result.receipt = await call("confirm_smart_list", { planToken: preview.planToken, confirmation: "apply" });
        await record({ stage: "receipt", receipt: result.receipt });
        console.log(JSON.stringify({ name: input.name, status: result.receipt.status, id: result.receipt.after?.id }));
        if (result.receipt.status !== "verified") throw new Error("creation_uncertain");
      }
    }
  }
} catch {
  console.error(JSON.stringify({ error: "smart_list_acceptance_failed_inspect_private_receipts_do_not_retry_writes" }));
  process.exitCode = 1;
} finally {
  await writeFile(receiptPath, JSON.stringify(results), { flag: "wx", mode: 0o600 });
  await journal.close();
  await client.close();
}
