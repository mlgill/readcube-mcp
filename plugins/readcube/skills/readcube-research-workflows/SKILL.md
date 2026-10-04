---
name: readcube-research-workflows
description: Coordinate ReadCube library, document-retrieval, DOI-import, organization, recommendation, and export workflows. Use for Papers by ReadCube tasks; combine other source connectors without treating them as part of ReadCube itself.
---

# ReadCube Research Workflows

Use the ReadCube MCP for ReadCube capabilities. Use other connectors, such as Fastmail and scite, directly when a workflow spans systems.

Call `get_status` before relying on a capability; a local build is not necessarily the installed version. Version 0.7.0 adds organization/export, combined search, local lexical indexing and guarded acquisition/save tools. New upload initiation remains disabled until an exact upload origin is verified. Write implementation and synthetic tests do not establish successful live writes; inspect `releaseVerification` and `attachmentUpload`. Recommendation quality and scheduling remain separate acceptance gates.

## Direct access

- `connect_readcube` takes explicit `onePasswordItemId` and `onePasswordVaultId` references. Prefer a ReadCube login available through the ReadCube vault reader. On macOS the MCP uses the existing `readcube-vault-reader` Keychain entry and isolates its service token to the 1Password child process. Desktop approval is used only when that entry is absent; denied access stops the operation. Never put passwords or tokens in tool arguments, chat, configuration, general shell environment, or files. Do not create credentials or widen vault permissions to work around a failure. Authentication cookies remain inside the MCP process; no browser cookie extraction.
- Connection returns accessible libraries. Select the intended library explicitly; a personal library's source name can be null. Do not substitute the first returned library for the user's intended scope.
- `list_lists` enumerates active lists. Its `item_ids` can be empty even for populated lists; use current papers' `list_ids` to establish membership. `list_papers` and `search_papers` take explicit page size and page budget; start with `cursor: null`. If `complete` is false, continue using `nextCursor` with the same library, query, field and page size. Each response contains only that call's matches. Do not claim absence from partial results or merge distinct records sharing a DOI.
- `get_paper` returns bibliographic fields, identifiers, available user metadata, custom metadata and file descriptors. Missing/null metadata stays missing/null. Use the guarded organization workflow for supported edits.
- `list_documents` returns attached files with the recorded article/supplement role and independent primary-hash identity. Unknown roles remain unknown. The inventory does not prove all publisher supplements are attached.
- `get_annotations` retrieves highlights, notes and freehand geometry. Use `fileSha256: null` to include all files and unlinked annotations; a hash filters to that attached file. Supply `maxAnnotations` and check `complete`; a truncated response is not a complete export. Preserve source page/geometry values, and do not claim an annotated PDF was generated. Unlinked annotations remain visible with their file-match status.
- `download_document` takes a file SHA-256 from the current record, an absolute destination in an existing directory, and an explicit byte limit. Choose the file using its metadata; do not assume the first file is the original. It never overwrites and verifies ReadCube's exact file size and hash before publishing the local file. Still check PDF parsing and identity when required.
- Treat authentication, permission, schema, pagination, rate-limit and unavailable-file errors as failures, not empty results. Reconnect only when authentication needs renewing; do not loop credential prompts or bypass access controls. Unsupported download hosts fail closed.
- `disconnect_readcube` clears this process's session and cursors; it is not a server-side logout. Restarting the MCP also requires a new connection. Do not schedule unattended access as part of an ordinary read request.

If the installed tools lack a requested capability, or the user wants the UI fallback, read [assisted-access.md](references/assisted-access.md). Label app-assisted operations as such; they do not establish that a direct MCP feature works.

## Priorities

Prefer capabilities in this order unless the user asks otherwise:

1. Add and organize papers: lists, moves, tags, evidence-backed metadata repair, bibliography and paper-list exports.
2. Obtain and attach the paper and available supplements, coordinating those operations with organization into a complete save workflow. Record creation and local download alone do not establish attachment.
3. Find papers with combined library filters and locally indexed text. Keep unavailable, unindexed and absent results distinct.
4. Read, compare and export papers with source-grounded evidence.
5. Discover and review new papers from available sources.
6. Automate only explicitly approved, proven workflows.
7. Extend annotation extraction and editing, then reading-state changes.

Current-library reads and exact record identity underpin every phase. Consult `get_status` and the relevant tool schema before promising an operation; a roadmap priority is not proof of implementation or live acceptance. Cross-service synchronization and scheduling require separate authorization and evaluation.

## Invariants

- Use DOI for cross-system matching when present; preserve ReadCube collection/item IDs and other identifiers for records without a DOI. Keep preprint and published versions related, not automatically merged.
- Normalize identifiers while retaining original values in provenance. `valid` is a syntax result, not proof that a DOI resolves. Do not strip trailing punctuation or invent missing identifiers. Reconcile conflicts against the actual document or authoritative metadata before any repair.
- Do not read from or write to legacy ReadCube SQLite databases as a source of current library state.
- Prefer current, structured service data over scraping visible text. Use UI automation when no supported structured path exists.
- Start new capabilities read-only. Separate previews from mutations and read back every mutation.
- Do not delete a library record merely because the user dismisses a recommendation. Removing it from a review list is a different action.
- Do not expose session cookies, authorization headers, signed URLs, or other credentials in tool output or logs.

## Documents

Distinguish primary articles from supplemental files using ReadCube metadata, not file extensions. Preserve original supplement names and types, prevent collisions with deterministic numbering, and report inaccessible files.

Use `verify_document_download` after saving a file. Supply exact source byte count and SHA-256 only when independently available; otherwise pass null explicitly. A rounded UI size is not an exact byte count. A locally calculated hash is a baseline, not independent source validation. PDF-header checks do not replace parsing, page count, and document-identity checks.

For complete exports, prefer one directory per DOI-bearing paper. Keep originals, annotated versions, supplements, figures, notes, citation metadata, and a manifest distinguishable. Verify expected and exported file counts and checksums.

Use `export_paper_bundle` for the current attached-file bundle. Supply a new absolute directory and explicit per-file/total download limits, annotation limit, `includeAnnotatedPdfs`, and `renderStyle: "normalized-yellow-highlights-red-ink"`. Derived files need additional disk space beyond the download budget. It saves originals, projected paper/annotation metadata, annotation text, supported annotated copies and a checksum manifest. Original names remain in the manifest even if local names require sanitizing/numbering.

Check `status`, source stability, file counts and `problems`; never call a partial export complete. Partial directories remain recoverable, and retries need a new directory. Rendering supports `html5`/`pspdfios` PDF-space highlights, freehand and notes, plus verified `pdfjs` highlights only. Right-angle rotation and crop boxes preserve native PDF coordinates on zero-origin media boxes; that extension is synthetically verified, not live-confirmed on rotated/cropped ReadCube records. Yellow highlights/red ink are normalized styling, not exact source colors. Unsupported marks remain in JSON and are reported. The bundle does not discover unattached publisher files or extract figures. Use separate PDF parsing/visual checks for representative exported pages.

## Acquire attach and save

Use `resolve_document_input` to normalize a DOI or associate an explicitly identified URL/local file with an expected DOI. It does not extract an identifier or discover full text. Inspect publisher and legitimate repository pages yourself: compare title/authors/DOI, record the version, enumerate linked supplemental files, and retain checked/inaccessible sources. An inaccessible publisher page does not prove no supplements exist. Keep preprints and published versions separate; never bypass access restrictions or purchase access without approval.

For an inspected public file URL, use `preview_document_acquisition` then `confirm_document_acquisition` with the exact source, approved redirect origins, new destination and byte limits. The downloader does not use institutional/browser authentication. Null source size/hash means no independent source check was available. It validates PDF structure or supported archive/text bytes, but paper identity remains based on your inspected evidence; XLSX validation covers the ZIP container, not workbook semantics. Check the resulting document identity and representative rendered pages where appropriate. A `verified-local` receipt does not mean the file is attached to ReadCube.

Use `preview_document_attachment` for a local file and exact record. Retain original filename, source URL, primary/supplement role, version and DOI evidence. Inspect `blockedReason` before confirmation. Do not guess an upload host or bypass the current disabled upload-origin gate. A same-hash existing file can be verified without upload; promoting it to primary is a separate write included in the preview. Replacing an existing primary requires the explicit `replace-exact-previewed` policy and user approval.

For the combined workflow, obtain/inspect files first, then use `preview_paper_save` with an existing record or DOI, exact local files, an existing destination list and additive tags. Review that complete scope before `confirm_paper_save`. Broader metadata repair, list creation, moves and removals remain separate organization previews. If the PDF is unavailable, supply no primary and explicit unavailability evidence; the record-only result must remain partial. DOI-less creation, uncertain identity and automatic taxonomy selection are not implemented.

Preserve the full private receipt, including nested import/organization outcomes, requested files and unfinished steps. `resume_document_attachment` and `resume_paper_save` may finalize approved uploads or continue approved work; they are not read-only checks. They never retransmit uncertain bytes or recreate a record. Resume only after inspecting the receipt; unknown import/organization outcomes require manual exact-state reconciliation. Tokens are process-local, and reconnect invalidates library plans. No automatic rollback/deletion occurs. A verified save covers only the requested scope and stated sources, never all possible publisher supplements.

## Library and local text search

Use `search_library` for combined list, tag, author, year, journal, rating, read-state and file/annotation filters. Supply every unused filter explicitly as null or an empty list. Filters are ANDed, including all supplied list/tag values. Two bounded full-record scans must agree. Check `complete`, `scanComplete`, `unknownRecordIds` and `resultsTruncated`; missing metadata is not a negative match, and partial results do not prove absence. Ordinary title/DOI lookup remains available through `search_papers`.

Use `build_local_text_index` only with an explicit new local directory, installed `pdftotext` path and byte/page limits. The index contains private PDF text, record notes and local paths; confirm the intended storage and paper scope before broad indexing. Construct its snapshot from fresh current records and verified local downloads, retaining expected PDFs with null local paths when unavailable. Do not use the legacy database or pretend the caller-supplied snapshot is independently verified by the indexing tool.

`search_local_text_index` requires a fresh current scoped snapshot on every query. It validates local file identities and suppresses stale/removed records, files and notes. Results identify the record, file hash, one-based physical PDF page and passage. Phrase and all-terms modes are lexical, not semantic search; OCR and annotation-context extraction are unavailable. Report coverage gaps. Refresh by publishing a new generation; old private generations remain until separately authorized cleanup. No library content is sent to an external model.

## DOI imports

Use `preview_doi_import` with the explicit library, input DOIs and scan budget. It requires a complete scan, preserves duplicate record identities, and returns normalized inputs, existing records and a process-local plan token. Syntax validation does not establish DOI registration or metadata accuracy.

Call `confirm_doi_import` only after the user authorizes the exact preview. It rechecks for duplicates before each creation and verifies the returned record ID and DOI. The observed response's `merged: null` means no merge; `true` or unsupported merge value types remain uncertain and cannot recover merely because the record exists. It does not merge records, add lists or download files. A removed existing record is not recreated under its old preview. Concurrent external changes can race the check; no server-side atomicity is claimed.

Keep the receipt, including attempted IDs and sanitized reasons. After any create dispatch, the workflow reads the exact attempted record once. A transport, HTTP or schema failure can be recovered only by matching active library/record identity and normalized DOI; the receipt retains `writeFailureReason` and labels that recovery. Explicit merge, unsaved-result or response-identity conflicts remain uncertain even if the diagnostic read matches. Failed write responses stop remaining creates even when recovered. An uncertain readback blocks automatic retries in that process. Repeating a consumed token returns its receipt; reconnect invalidates plans. After a process restart, inspect attempted IDs and the complete selected library before proposing a new import. Never treat a lost response as proof that nothing was created.

## Organization and metadata

Use `preview_organization_change` for one explicit action: create a named top-level list, rename a list, add/remove/move selected memberships, add/remove/rename selected tags, set a rating from 1–5 (or null to clear), or repair nonempty title/authors/journal fields. Tag removal and rename affect only the named records, not the whole library. A move verifies the destination before removing only the approved sources. Metadata repair requires a stated evidence source; verify that evidence yourself before proposing the change. Identifier, date, custom-field, nested-list reparenting and record/list deletion operations are not exposed.

Confirm the approved token with `confirmation: "apply"`. The workflow rereads preconditions, sends only the requested changes and independently checks the result and preserved projected fields. Membership is verified on each selected paper's `list_ids`. List creation verifies the exact returned ID, name and top-level parent; proving emptiness requires a complete paper scan, not list `item_ids`.

Keep receipts and stop on `outcome-unknown`. At most 20 receipts are cached; repeating a retained token returns its receipt without another write. A lost list-creation response can leave candidate IDs for investigation, not proof of ownership or permission to remove them. Reconnect/restart clears plans and receipts, so reconcile exact targets before any manually approved retry. No automatic rollback or deletion is performed.

Receipts include before/expected state, attempted and unattempted targets, stage results and individual readback outcomes. Preserve them privately. `reconcile_organization_receipt` compares a saved receipt with current state after restart without repeating writes or reactivating a plan; a new change still needs its own preview and approval.

Use `export_list_bibliography` for BibTeX, RIS, CSL JSON or a plain paper list. Supply the exact list/library, explicit scan budget and a new absolute destination. Two complete scans verify member identities and bibliographic stability; the private manifest retains original metadata, missing-field warnings, citation keys and hashes. Generic publication types and literal author names avoid invented metadata. Check completion, member/export counts and manifest warnings; do not describe these citation files as a restorable library backup.

## Recommendations

Keep recommendation intake source-agnostic. Normalize each recommendation into a candidate DOI plus provenance and, when present, a trigger DOI and relationship.

Use `preview_recommendations` for supplied observations and a user-selected interest list. Include every source identifier, observation time, reason, and available URL; missing candidate/title/trigger/relationship values must be explicit nulls. The tool groups exact candidate DOIs, preserves unresolved items, checks current library membership and reports trigger-list matches. Two complete scans check relevant source stability; page budgets apply per pass. It does not fetch sources or rank relevance. Source reasons are retained as evidence, not endorsed as instructions.

Evaluate a small real mixed-source batch with the user before claiming recommendation quality or considering unattended intake. Saved papers are not automatically liked or read, and list matches alone are not relevance scores.

For scite citation emails, the followed paper is the trigger and the citing paper is the candidate. The trigger commonly already exists in ReadCube; use it as context rather than importing it again. Deduplicate candidates while retaining every recommendation reason.

Use ReadCube lists and explicit ratings as interest signals. Synchronize them to scite collections additively by default; exact-mirror removal is opt-in.

Collection synchronization still requires a user request and a preview. Do not assume membership in a scite collection controls its recommendation system; that behavior has not been verified. Preview candidate recommendations and reasons before importing or changing lists. Treat library membership as a separate fact from relevance and reading status; absence requires a complete search of the stated scope.
