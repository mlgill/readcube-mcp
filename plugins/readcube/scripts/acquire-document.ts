// Agent-approved standalone acquisition. No ReadCube session or record needed.
// Build first, then run from any directory: node /path/to/dist/acquire-document.js REQUEST_JSON EXISTING_PRIVATE_OUTPUT_DIRECTORY
import { readFile, open } from "node:fs/promises";
import { join } from "node:path";
import { DocumentAcquisitions, acquisitionInputSchema, allocateDownloadDirectory, publicDnsResolver, publicHttpsTransport } from "../src/acquisition.js";

const [requestPath, outputRoot, ...extra] = process.argv.slice(2);
const usage = "Usage: node dist/acquire-document.js REQUEST_JSON EXISTING_PRIVATE_OUTPUT_DIRECTORY";
if (requestPath === "--help" && !outputRoot && !extra.length) {
  console.log(`${usage}\n\nREQUEST_JSON contains paper_title and an acquisition object. The output directory must already exist.`);
} else if (!requestPath || !outputRoot || extra.length) throw new Error(usage);
else {
const request = JSON.parse(await readFile(requestPath, "utf8"));
if (typeof request.paper_title !== "string" || !request.paper_title.trim()) throw new Error("verified_paper_title_required");
const input = acquisitionInputSchema.parse({ ...request.acquisition, document: { ...request.acquisition.document, path: outputRoot } });
const directory = await allocateDownloadDirectory(outputRoot, input.document.identity);
// Keep the publisher's name inside a paper-keyed, unique attempt directory.
// Supplied path is never used as the output: it cannot collide with another PDF.
input.document.path = join(directory, input.document.fileName);
const receiptPath = join(directory, "acquisition.jsonl");
if (input.document.fileName === "acquisition.jsonl") throw new Error("reserved_receipt_filename");
const acquisition = new DocumentAcquisitions(publicDnsResolver, publicHttpsTransport);
const preview = await acquisition.preview(input);
// Reserve the receipt before network work; never overwrite another attempt.
const receiptFile = await open(receiptPath, "wx", 0o600);
try {
  await receiptFile.writeFile(JSON.stringify({ status: "started", paper_title: request.paper_title, preview }) + "\n");
  await receiptFile.sync();
  const receipt = await acquisition.confirm(preview.planToken, "download");
  await receiptFile.writeFile(JSON.stringify({ status: "finished", receipt }) + "\n");
  await receiptFile.sync();
  console.log(JSON.stringify({ status: receipt.status, reason: receipt.reason, path: receipt.path }));
  if (receipt.status !== "verified-local") process.exitCode = 1;
} finally { await receiptFile.close(); }
}
