# Assisted current-library access

Use when `get_status` does not expose the required current-library operation. This workflow requires authenticated UI tools supplied by the host; it is not implemented inside the MCP. If those tools or the session are unavailable, report that prerequisite rather than querying a legacy database.

## Lookup

1. Inspect the running Papers/ReadCube app or a user-selected authenticated web session. Do not extract cookie stores, tokens, or session headers. A pending update can be deferred to keep the session intact.
2. Select the intended library or list. Record its scope and observation time. A personal-library search does not cover shared libraries automatically.
3. Search using the actual search control, then inspect the resulting state. Match candidate title, authors, year and identifiers in its details panel. Retain collection/item IDs from the observed record route in the private result; do not derive routes for unobserved records.
4. Treat visible labels as potentially truncated. Expand relevant fields or corroborate against the document before claiming an exact identifier match. Report ambiguous or incomplete matches. One visible page is not the entire library.

## Original file download

1. Select the record, then its Files panel. Capture each requested file's displayed name, role, size and page count when available. Do not open the reader just to select the record: reader navigation may affect recently-read state.
2. Use the file's More > Download action where available. Avoid the adjacent Delete File action. This was tested in the desktop app on 2026-10-01; controls must be rediscovered from the current UI each time.
3. Save to a new explicit destination without overwriting an existing file. In a macOS save dialog, use Go to Folder for the destination directory and a basename in Save As; putting a full path in Save As can create a colon-containing filename instead.
4. Read back the actual saved path. A success toast alone is insufficient. Run `verify_document_download`, supplying null for unavailable exact source size/checksum. Do not copy an observed signed URL into the conversation, repository, manifest, or a command; let the app perform its download. Where tool support permits, suppress or redact save-dialog observations that expose signed URLs.
5. For a PDF, verify it parses, compare page count when available, and check title/authors on the first page. Use host PDF tools; the MCP's header check alone does not validate PDF structure or identity. For a supplement, check its actual format and preserve its original name/type.
6. Return saved paths, available verification evidence and remaining uncertainty. Do not mark an export complete unless every requested attachment is accounted for. Restore temporary search filters when practical.

## Limits

The tested case was one original open-access PDF from a personal library. It does not establish access to all subscription PDFs, annotated exports, supplements, shared-library permissions, or complete library pagination. Test these separately. Do not replace a ReadCube original with a publisher/arXiv copy without disclosing the different source.
