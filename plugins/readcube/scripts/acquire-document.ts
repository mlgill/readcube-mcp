// Agent-approved standalone acquisition. No ReadCube session or record needed.
// Build first, then run from any directory: node /path/to/dist/acquire-document.js REQUEST_JSON EXISTING_PRIVATE_OUTPUT_DIRECTORY
import { readFile } from "node:fs/promises";
import { publicDnsResolver, publicHttpsTransport } from "../src/acquisition.js";
import { runStandaloneAcquisition } from "../src/acquisition-runner.js";

const [requestPath, outputRoot, ...extra] = process.argv.slice(2);
const usage = "Usage: node dist/acquire-document.js REQUEST_JSON EXISTING_PRIVATE_OUTPUT_DIRECTORY";
if (requestPath === "--help" && !outputRoot && !extra.length) {
  console.log(
    `${usage}\n\nREQUEST_JSON contains paper_title and an acquisition object. The output directory must already exist.`,
  );
} else if (!requestPath || !outputRoot || extra.length) throw new Error(usage);
else {
  const request = JSON.parse(await readFile(requestPath, "utf8"));
  const result = await runStandaloneAcquisition(request, outputRoot, {
    resolve: publicDnsResolver,
    transport: publicHttpsTransport,
    afterPublish: null,
  });
  console.log(
    JSON.stringify({
      status: result.status,
      reason: result.reason,
      path: result.path,
      observed_at: result.observed_at,
    }),
  );
  if (result.status !== "verified-local") process.exitCode = 1;
}
