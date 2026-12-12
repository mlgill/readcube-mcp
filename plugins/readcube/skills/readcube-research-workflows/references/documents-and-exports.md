# Documents and exports

Distinguish primary articles from supplemental files using ReadCube metadata, not file extensions. Preserve original supplement names and types, prevent collisions with deterministic numbering, and report inaccessible files.

Use `verify_document_download` after saving a file. Supply exact source byte count and SHA-256 only when independently available; otherwise pass null explicitly. A rounded UI size is not an exact byte count. A locally calculated hash is a baseline, not independent source validation. PDF-header checks do not replace parsing, page count, and document-identity checks.

For complete exports, prefer one directory per DOI-bearing paper. Keep originals, annotated versions, supplements, figures, notes, citation metadata, and a manifest distinguishable. Verify expected and exported file counts and checksums.

Use `export_paper_bundle` for the current attached-file bundle. Supply a new absolute directory and explicit per-file/total download limits, annotation limit, `includeAnnotatedPdfs`, and `renderStyle: "normalized-yellow-highlights-red-ink"`. Derived files need additional disk space beyond the download budget. It saves originals, projected paper/annotation metadata, annotation text, supported annotated copies and a checksum manifest. Original names remain in the manifest even if local names require sanitizing/numbering.

Check `status`, source stability, file counts and `problems`; never call a partial export complete. Partial directories remain recoverable, and retries need a new directory. Rendering supports `html5`/`pspdfios` PDF-space highlights, underlines, freehand and notes, plus verified `pdfjs` highlights and underlines. Right-angle rotation and crop boxes preserve native PDF coordinates on zero-origin media boxes; that extension is synthetically verified, not live-confirmed on rotated/cropped ReadCube records. Yellow highlights/red underlines and ink are normalized styling, not exact source colors. Unsupported marks remain in JSON and are reported. The bundle does not discover unattached publisher files or extract figures. Use separate PDF parsing/visual checks for representative exported pages.
