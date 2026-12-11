import { readFile } from "node:fs/promises";
import { localCommand, runInspection, runNitroOcr } from "../src/nitro-ocr.js";

const [operation, requestPath, ...extra] = process.argv.slice(2);
const usage = "Usage: node dist/nitro-ocr.js inspect|ocr REQUEST_JSON";
if (operation === "--help" && !requestPath && !extra.length) {
  console.log(
    `${usage}\nLocal PDFs only; no network or ReadCube writes. Explicit limits, SHA-256 and new private destination required. OCR requires Nitro PDF Pro on macOS, visually reviewed textless pages, and native automation approval. No automatic retry or custom timeout.`,
  );
} else if (!["inspect", "ocr"].includes(operation ?? "") || !requestPath || extra.length) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    const request: unknown = JSON.parse(await readFile(requestPath, "utf8"));
    const result =
      operation === "inspect"
        ? await runInspection(request, localCommand)
        : await runNitroOcr(request, localCommand, process.platform);
    console.log(JSON.stringify({ status: result.status, libraryWritten: false }));
  } catch (error) {
    console.error(
      error instanceof Error && /^ocr_[a-z_]+$/.test(error.message)
        ? error.message
        : "ocr_request_or_operation_failed; inspect the private attempt directory",
    );
    process.exitCode = 1;
  }
}
