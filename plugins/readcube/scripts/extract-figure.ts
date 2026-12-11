import { readFile } from "node:fs/promises";
import { extractFigure } from "../src/figure-extraction.js";

const [requestPath, ...extra] = process.argv.slice(2);
const usage = "Usage: node dist/extract-figure.js REQUEST_JSON";
if (requestPath === "--help" && !extra.length) {
  console.log(
    `${usage}\nExtract a local PDF region as PNG and/or native SVG. Explicit SHA-256, one-based physical page, displayed top-left crop in points, PNG DPI, provenance, new destination and Poppler executable paths are required. No network, ReadCube writes, dependency installation, overwrite or subprocess timeout. SVG may retain raster artwork. Partial/failed results have nonzero exit status and a manifest in the destination. See skills/readcube-research-workflows/references/figure-extraction.md.`,
  );
} else if (!requestPath || extra.length) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    const request: unknown = JSON.parse(await readFile(requestPath, "utf8"));
    const result = await extractFigure(request);
    console.log(
      JSON.stringify({
        status: result.status,
        destination: result.request.destination,
        outputs: result.outputs,
        errors: result.errors,
      }),
    );
    if (result.status !== "complete") process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof Error && /^figure_[a-z_]+$/.test(error.message)
        ? error.message
        : "figure_request_or_operation_failed",
    );
    process.exitCode = 1;
  }
}
