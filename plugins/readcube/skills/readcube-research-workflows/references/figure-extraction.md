# Local figure-region extraction

Use this standalone helper when a user needs an explicitly selected region from a local PDF for a brief, presentation, or other artifact. It does not require a ReadCube account, call the service, acquire documents, or modify the library. The agent chooses and visually checks the region; the helper does not infer it from a figure label or caption. Confirm that the local PDF is the intended publication/version before naming its provenance.

## Request and execution

From the installed ReadCube plugin directory, use the bundled command:

```sh
node dist/extract-figure.js --help
node dist/extract-figure.js /absolute/path/to/figure-request.json
```

For source development, the equivalent command is `node --import tsx scripts/extract-figure.ts REQUEST_JSON`. The reusable API is `extractFigure(request)` from `src/figure-extraction.ts`; `figureExtractionRequestSchema` exposes the same validation. No environment-derived renderer choices or automatic dependency installation occur. Select existing Poppler binaries explicitly. If they are unavailable, report that requirement rather than silently selecting another renderer.

Every field is required. Supply JSON `null` for unknown provenance values and unused renderer settings. Example placeholders must be replaced with inspected local facts; the source hash is the SHA-256 of the exact PDF bytes, not a DOI, attachment ID, or a hash of its extracted text:

```json
{
  "localPdf": "/absolute/path/to/paper.pdf",
  "sourceSha256": "REPLACE_WITH_64_LOWERCASE_HEXADECIMAL_SHA256_CHARACTERS",
  "physicalPage": 4,
  "crop": { "x": 54, "y": 108, "width": 360, "height": 216 },
  "formats": ["png", "svg"],
  "pngDpi": 144,
  "provenance": {
    "sourceId": "Exact DOI, ReadCube record ID, or other stable source identifier",
    "citation": "Source citation verified against the local PDF",
    "version": null,
    "sourceUrl": null,
    "figureLabel": "Figure 2, panels A–B"
  },
  "destination": "/absolute/path/to/new-figure-directory",
  "pdftoppmPath": "/opt/homebrew/bin/pdftoppm",
  "pdftocairoPath": "/opt/homebrew/bin/pdftocairo"
}
```

`physicalPage` is **one-based physical PDF page order**, including covers and front matter; it is not the printed page number. The crop is `x, y, width, height` in **displayed CropBox top-left points**, with 72 points per inch. Measure it after the PDF's page rotation is applied. It must fit completely within the displayed CropBox. PNG pixels scale by `pngDpi / 72`; output dimensions round upward to whole pixels. PNG DPI is explicit and at most 2400, with a maximum of 32,768 pixels per side and 100 million pixels total. These fixed bounds fail with an error; the helper never silently lowers resolution.

For PNG only, set `formats` to `["png"]` and `pdftocairoPath` to `null`. For SVG only, set `formats` to `["svg"]`, `pngDpi` to `null`, and `pdftoppmPath` to `null`. SVG uses PDF points and does not use the PNG DPI setting. `sourceUrl` must be an HTTP(S) URL without username/password credentials, or `null`. Duplicate formats, unknown fields, relative paths, absent fields, and inconsistent settings fail validation. Destination parents must already exist; the final destination must not exist, even as an empty directory or symlink.

## Geometry and fidelity

The helper reuses the PDF geometry transforms to convert the displayed selection into PDF user space. It copies the selected page into a temporary PDF, sets its MediaBox and CropBox to the selected region, retains its rotation, and invokes Poppler without a shell. The original source PDF is never written. Tests check actual rendered pixels for 0°, 90°, 180°, and 270° pages with offset CropBoxes and offset MediaBoxes, plus one-based selection from a multipage source.

Non-right-angle rotations, invalid or out-of-MediaBox CropBoxes, encrypted/invalid PDFs, and non-default `/UserUnit` scaling fail closed. No heuristic coordinate correction is attempted. PNG uses a white background. Poppler's rendering may differ from the source viewer for annotations, fonts, transparency, and other PDF features, so visually inspect every selected figure before including it in a deliverable.

SVG is generated directly by **`pdftocairo -svg`**, preserving supported vector drawing content. It is not a PNG wrapped in an SVG. Existing raster artwork and renderer fallback regions may remain raster; text may become outlines. The helper does not claim to convert raster artwork to vector paths. It produces a visual crop, not a semantic image extraction or a secure redaction artifact; clipping can leave nonvisible content in vector definitions. Always attribute the source and retain the appropriate source/version context when reusing a figure.

## Outputs, provenance, and failures

A new private destination contains `figure.png` and/or `figure.svg`, plus `manifest.json`. The manifest records:

- The complete explicit request and supplied provenance, without inventing unknown version or URL values.
- Resolved source path, actual SHA-256, byte length, and page count.
- Original MediaBox/CropBox/rotation, displayed dimensions, physical page, displayed crop, and native PDF crop.
- Requested and resolved renderer paths, observed Poppler versions, and exact invocation arguments. Temporary input/output argument paths describe the completed invocation and are removed after use.
- Each published output's relative filename, SHA-256, byte length, and PNG pixel dimensions.
- `complete`, `partial`, or `failed` status, per-format errors, and the vector/raster fidelity disclosure.

The source hash must match before a destination is created. Validation, unavailable renderer, or existing-destination errors exit nonzero without replacing any output. Destination reservation uses exclusive directory creation and each final file uses exclusive creation. Render failures may still yield another requested format: the helper returns `partial` with the verified output and an error entry, or `failed` with no output. Both yield a manifest and a nonzero CLI exit code. The API returns those manifests so callers must check `status`; rejected promises indicate setup/validation or filesystem failures. Filesystem failures can prevent writing a manifest and must not be presented as successful extraction.

Temporary cropped PDFs and incomplete renderer output are removed after the attempt. A failed or partial attempt directory is retained; inspect its manifest and choose a new destination for an explicit retry. Do not overwrite it or report missing formats as completed. No subprocess timeout, renderer fallback, retry, network request, authentication, library write, or software installation is introduced.
