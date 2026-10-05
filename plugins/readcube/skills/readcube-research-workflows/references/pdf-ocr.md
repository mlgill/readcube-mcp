# Local PDF preparation with Nitro

Primary use: a requested paper download has scanned text but no usable text layer. Inspect and, when needed, OCR the local PDF **before its first upload**. Native text is sufficient; absence of prior OCR is not itself a defect. A browser's inability to select text does not prove the underlying PDF lacks text.

The bundled `dist/nitro-ocr.js` is a standalone local helper, not an MCP tool. Resolve it from the plugin root (three levels above this reference directory); check that the file exists in the installed version, or use the explicitly identified source checkout after building it. Do not silently assume an older plugin has the helper. It requires Node 22+, installed Poppler `pdftotext`, and macOS with Nitro PDF Pro for OCR. It never downloads, uploads, or changes ReadCube. Native macOS automation approval remains in control; do not bypass a denial.

## Inspect, prepare, verify

1. Acquire through the usual verified download workflow, retaining the original and source identity. Use `download_document` for an existing attachment or acquisition tools for a public source. Hash local bytes and record whether the hash was independently provided or only locally computed.
2. Create a private, user-owned parent directory (mode 0700). Run `node /absolute/plugin/root/dist/nitro-ocr.js inspect /absolute/inspect-request.json` with all fields below. The destination must be a new, canonical absolute child path. The helper refuses overwrite and saves a private copy plus page-level extraction report.
3. Read the report and visually inspect pages without text. Blank pages and figure-only pages need no OCR. Sparse, garbled or partly missing text needs separate review; this helper deliberately refuses to re-OCR any page already containing text. Do not strip a real paper's existing text to force it through this route.
4. For genuine textless scanned pages, run the `ocr` operation with a **different new destination**, the original hash, explicit one-based physical page numbers, the Nitro app path, and `visualReviewConfirmed: true`. Confirmation means the agent actually viewed these pages, not a silent default or a fresh user prompt on every authorized intake. Encrypted PDFs, forms/signatures and PDFs containing embedded annotations are refused for separate handling. Preserve external ReadCube annotations as well; they are not detected by this local helper.
5. Nitro receives only the selected pages in an isolated working PDF. The helper then inserts their results into a copy of the original, checking page geometry, text gain and unchanged extracted text on unselected pages. The original remains untouched. `receipt.json` identifies `processed.pdf` and both hashes. `ready-for-visual-review` is not approval to upload.
6. Render the full result and compare selected pages and representative untouched pages with the original. Check layout, charts/equations and recognisable text, not just character counts. OCR can misrecognise scientific symbols and reading order. If checks pass, record that review privately and use the processed file for the existing guarded attachment/save preview. Retain original source URL/DOI/version and the transformation receipt; the changed hash is a derived local hash, not the publisher's hash. Verify the attached hash and role by exact current-record readback (and download when testing upload fidelity).

Inspection request (all values explicit; paths, hash and budgets are examples to replace):

```json
{
  "schemaVersion": 1,
  "sourcePath": "/absolute/paper.pdf",
  "destinationDirectory": "/absolute/private-run/inspection-1",
  "expectedSha256": "REPLACE_WITH_64_LOWERCASE_HEX_DIGITS",
  "pdftotextPath": "/opt/homebrew/bin/pdftotext",
  "maxFileBytes": 50000000,
  "maxPages": 200,
  "maxTextBytes": 5000000
}
```

For OCR, add `nitroApplicationPath` (for example `/Applications/Setapp/Nitro PDF Pro.app`), `pages` (for example `[2, 3]`) and `visualReviewConfirmed: true`; select a new destination. Do not send OCR-only fields to `inspect`.

Failures preserve the attempt directory and a dispatch marker. Never retry an ambiguous Nitro action automatically, reuse its directory, overwrite its files or close unrelated documents. Inspect the exact open document, current bytes and private diagnostic first. Only start a new attempt once the previous operation's state is understood. No custom timeout or retry loop is added.

## Separate download and re-upload

Downloading does not require OCR or re-upload. Re-upload uses the existing `preview_document_attachment` / `confirm_document_attachment` workflow, with current exact record identity, same-hash duplicate handling and a separately approved primary policy. A requested replacement needs `replace-exact-previewed` and the existing old-primary/supplement-role checks; don't delete the old file as cleanup. Stop if annotations could be orphaned. New-paper intake should OCR before first attachment, avoiding replacement and a redundant uploaded source copy.

Testing with rasterized public-paper copies stays local unless an upload test is explicitly needed. Never attach an intentionally degraded test PDF as a real paper. This helper does not automatically audit or rewrite the existing library.
