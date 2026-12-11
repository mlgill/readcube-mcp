---
name: readcube-research-workflows
description: Coordinate ReadCube library, document-retrieval, import, organization, reading, comparison, annotation, recommendation, and export workflows. Use for Papers by ReadCube tasks; combine other source connectors without treating them as part of ReadCube itself.
---

# ReadCube Research Workflows

Before internet-service work, read the internet-access reference of the optional companion plugin `literature-scout` (its `readcube-discovery-intake` skill) when it is installed, including its bundled shared policy. If a managed computer is being used, the following may be required: use the browser profile that already holds the organization's single sign-on session; do not substitute another browser, a browser launched by automation, or a copied profile.

Use the ReadCube MCP for ReadCube capabilities. Use other connectors, such as Fastmail and scite, directly when a workflow spans systems.

For “the selected papers” in an open ReadCube browser tab, read [selected papers](references/selected-papers.md). Capture selection separately from current-record resolution and downstream operations; the MCP cannot itself inspect open tabs. Do not substitute a whole list, another tab or the desktop app's selection.

For one-off topic discovery, explicit paper additions or incremental cleanup of selected library records/lists, read the composable-workflows reference of the `readcube-discovery-intake` skill in the optional companion plugin `literature-scout` when it is installed; without it, compose these requests from the save and organization workflows below. These compose the same guarded operations without changing ongoing interests. Whenever topic enrichment is requested, use that skill's shared topic-tagging phase and its single configured vocabulary; do not maintain a separate tag list here.

For a printable research evidence brief with broader claims, concrete examples and paper-specific support/limitations, use the `readcube-research-brief` skill in the optional companion plugin `literature-scout`. It combines existing papers, explicitly scoped discovery, or both while reusing the library, acquisition and reading tools below; ordinary single-paper summaries remain here.

Call `get_status` before relying on a capability; a local build is not necessarily the installed version. Version 0.11.0 adds guarded management workflows with durable recovery journals; 0.10.0 added native smart lists. Reading packets, page evidence, region images, annotation context and guarded notes/reading-state edits remain available. Attachment uploads are enabled only for the live-verified ReadCube S3 bucket. Inspect `releaseVerification` and `attachmentUpload`; source-client, packaged, synthetic and live-write checks are distinct evidence. Recommendation quality and scheduling remain separate acceptance gates.

## Direct access

- `connect_readcube` takes explicit `onePasswordItemId` and `onePasswordVaultId` references and, on macOS, an explicit `keychainServiceName`: the service name of the user's Keychain entry that holds a 1Password service-account token. Use a ReadCube login available through the configured credential reader. On macOS the MCP reads that Keychain entry and isolates its service token to the 1Password child process; without `keychainServiceName` it fails with `credential_setting_missing`. Desktop approval is used only when that entry is absent; denied access stops the operation. Never put passwords or tokens in tool arguments, chat, configuration, general shell environment, or files. Do not create credentials or widen vault permissions to work around a failure. Authentication cookies remain inside the MCP process; no browser cookie extraction.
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
4. Read, compare and export papers with source-grounded evidence; extract annotation context and make separately requested note/reading-state changes.
5. Discover and review new papers from available sources.
6. Automate only explicitly approved, proven workflows.
7. Extend unsupported annotation geometry and source-exact styling only with separate evidence and acceptance.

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

Check `status`, source stability, file counts and `problems`; never call a partial export complete. Partial directories remain recoverable, and retries need a new directory. Rendering supports `html5`/`pspdfios` PDF-space highlights, underlines, freehand and notes, plus verified `pdfjs` highlights and underlines. Right-angle rotation and crop boxes preserve native PDF coordinates on zero-origin media boxes; that extension is synthetically verified, not live-confirmed on rotated/cropped ReadCube records. Yellow highlights/red underlines and ink are normalized styling, not exact source colors. Unsupported marks remain in JSON and are reported. The bundle does not discover unattached publisher files or extract figures. Use separate PDF parsing/visual checks for representative exported pages.

## Reading and annotation workflows

For summaries, cross-paper comparisons, questions about notes or marked passages, and selected figure/table exports, read [reading-and-annotations.md](references/reading-and-annotations.md). It explains how to ground synthesis in current page evidence, distinguish stored quotes from geometry-selected text, and keep note/reading-state edits separate from ordinary reading.

## Acquire attach and save

Before uploading a newly acquired PDF, check its page text. If text is absent or visibly incomplete, read [pdf-ocr.md](references/pdf-ocr.md) for the local Nitro preparation helper (0.11.1). OCR textless scanned pages before attachment when needed; do not OCR healthy native-text PDFs. Download, OCR and upload remain independent operations. A request to prepare a new download does not authorize replacing existing library attachments.

Use `inspect_document_input` for an explicit DOI, public HTML URL or supplied local PDF. Supply every origin and extraction budget; local PDF inspection needs an installed `pdftotext` path. It returns candidate identifiers, title/author evidence and ambiguity, not automatic identity or permission to import. Reference identifiers stay separate; no extractable DOI does not prove the paper lacks one. `resolve_document_input` remains a lightweight normalization-only helper.

Use `discover_document_sources` on explicitly selected publisher/repository pages, then compare title/authors/DOI and version before acquiring files. Review primary, supplement and unknown-role links, including non-PDFs. Cross-source role conflicts remain unknown. `checkedScopeComplete` covers listed pages; `inventoryComplete` also excludes redacted/unsafe link omissions. Neither proves exhaustive publisher coverage or supplement absence. Signed queries stay private; known public PLOS identifiers remain in provenance. An inaccessible publisher page does not prove no supplements exist. Keep preprints and published versions separate; never bypass access restrictions or purchase access without approval.

For an inspected public file URL, use `preview_document_acquisition` then `confirm_document_acquisition` with the exact source, approved redirect origins, new destination and byte limits. The downloader does not use institutional/browser authentication. Null source size/hash means no independent source check was available. Acquisition/attachment support PDF, XLSX, ZIP, CSV and plain text; other discovered formats remain unsupported/partial, not silently converted. It validates PDF structure or supported archive/text bytes, but paper identity remains based on inspected evidence; XLSX validation covers the ZIP container, not workbook semantics. Check document identity and representative rendered pages where appropriate. A `verified-local` receipt does not mean the file is attached to ReadCube.

Use `preview_document_attachment` for a local file and exact record. Retain original filename, source URL, primary/supplement role, version and DOI evidence; a DOI-less record instead requires `doi: null` and an explicitly confirmed matching title. Record/library IDs always remain authoritative. Inspect `blockedReason` before confirmation. Do not guess an upload host or bypass its exact bucket gate. A same-hash existing file can be verified without upload; promoting it to primary is a separate write included in the preview. Replacing an existing primary requires the explicit `replace-exact-previewed` policy and user approval. Promotion changes the selected file to article and demotes the former primary to supplement; verify both roles and preserved bytes.

For the combined workflow, obtain/inspect files first, then use `preview_paper_save` with an existing record or DOI, exact local files, an existing destination list and additive tags. A DOI-less new record uses the separate manual-record preview/confirmation first, then its exact ID and confirmed title in the save preview. Review that complete scope before `confirm_paper_save`. Broader metadata repair, list creation, moves and removals remain separate organization previews. If the PDF is unavailable, supply no primary and explicit unavailability evidence; the record-only result must remain partial. Do not convert uncertain identity into a new record.

Propose lists/tags from current organization and explicit user rules, with a reason for each selection. When unresolved, use the user's existing intake list if established; otherwise ask for a destination. Do not invent a taxonomy or create tags/lists merely to finish a save. Scoped requested supplements may be a subset of a larger inventory: disclose the selected and omitted counts, and retain incomplete coverage rather than claiming every supplement is saved.

Preserve the full private receipt, including nested import/organization outcomes, requested files and unfinished steps. `resume_document_attachment` and `resume_paper_save` may finalize approved uploads or continue approved work; they are not read-only checks. They never retransmit uncertain bytes or recreate a record. Resume only after inspecting the receipt; unknown import/organization outcomes require manual exact-state reconciliation. Tokens are process-local, and reconnect invalidates library plans. No automatic rollback/deletion occurs. A verified save covers only the requested scope and stated sources, never all possible publisher supplements.

When supported by `get_status`, `restore_pending_attachment` can restore a known pending attachment plan after a process restart. Supply its original complete preview, `pending` receipt and exact pre-upload `get_paper` snapshot. This read-only step rechecks local bytes, unchanged current record, upload ID and server upload state before restoring the original token. It does not upload or finalize anything. Then use a separately guarded/checkpointed `resume_document_attachment`. Unknown/failed outcomes, missing upload IDs, changed records and contradictory hashes remain blocked. Keep active clients alive while processing other papers when a normal upload is pending; do not disconnect and blindly create another attachment plan.

### Optional supplement retrieval

Supplement retrieval is an optional capability, not a required save/intake step. The owner's routine discovery/intake workflow skips all supplements, regardless of main-paper availability; use the supplement inspection, acquisition, format validation and attachment procedures above only when she explicitly requests supplements. If a main PDF cannot be obtained for any reason, retain its bibliographic entry with that main PDF pending, never a supplement substitute. Keep supplement-capable tools and source-routing knowledge available; this policy does not remove them.

For an explicit supplement request, do not attach one when the record has no primary file: a live 2026-10-04 test showed ReadCube automatically labeling the first supplement as the main article despite `primary: false`. Keep an explicitly requested download local until a supported role-preserving path is verified. If this has already happened, matching bytes do not resolve the role mismatch; retain the failed receipt and require separate reconciliation. Delete only the identified attachment when the user explicitly requests its removal, preserving the paper record; never automatically delete or reupload as recovery.

## Library and local text search

For smart-list definitions, native query syntax, creation or current members, read [smart-lists.md](references/smart-lists.md). Smart lists are separate from ordinary lists and are not represented by paper `list_ids`.

Use `search_library` for combined list, tag, author, year, journal, rating, read-state and file/annotation filters. Supply every unused filter explicitly as null or an empty list. Filters are ANDed, including all supplied list/tag values. Two bounded full-record scans must agree. Check `complete`, `scanComplete`, `unknownRecordIds` and `resultsTruncated`; missing metadata is not a negative match, and partial results do not prove absence. Ordinary title/DOI lookup remains available through `search_papers`.

Prefer `build_current_text_index` with explicit selected record IDs and local attached-PDF hash/path bindings. It reads each selected current record twice, checks stability, and builds a private index in a new directory with explicit installed `pdftotext` and byte/page limits. Missing notes/type projections and unavailable PDFs remain coverage gaps. The index contains private PDF text, notes and paths; confirm storage and scope before broad indexing. `build_local_text_index` remains available for caller-supplied snapshots but does not independently verify their service freshness. Never use the legacy database as current state.

`search_current_text_index` and `search_current_concept_index` re-read the explicit service scope twice on every query. The latter uses caller-supplied phrase alternatives: OR within a concept, AND across concepts on one page/note. Show the expanded phrases; this is lexical concept expansion, not embedding-based semantic retrieval. `search_local_text_index` instead requires a caller-supplied fresh snapshot. All validate local file identities and suppress stale/removed records, files and notes. Results identify record, file hash, one-based physical PDF page and passage. These index tools do not perform OCR; use the separate [local preparation workflow](references/pdf-ocr.md) when appropriate. Annotation context uses its separate tool rather than this index. Report coverage gaps; an absent query over incomplete scope does not prove library-wide absence. Refresh into a new generation; old private generations remain until separately authorized cleanup. No library content is sent to an external model.

## DOI imports

Use `preview_doi_import` with the explicit library, input DOIs and scan budget. It requires a complete scan, preserves duplicate record identities, and returns normalized inputs, existing records and a process-local plan token. Syntax validation does not establish DOI registration or metadata accuracy.

Call `confirm_doi_import` only after the user authorizes the exact preview. It rechecks for duplicates before each creation and verifies the returned record ID and DOI. The observed response's `merged: null` means no merge; `true` or unsupported merge value types remain uncertain and cannot recover merely because the record exists. It does not merge records, add lists or download files. A removed existing record is not recreated under its old preview. Concurrent external changes can race the check; no server-side atomicity is claimed.

Keep the receipt, including attempted IDs and sanitized reasons. After any create dispatch, the workflow reads the exact attempted record once. A transport, HTTP or schema failure can be recovered only by matching active library/record identity and normalized DOI; the receipt retains `writeFailureReason` and labels that recovery. Explicit merge, unsaved-result or response-identity conflicts remain uncertain even if the diagnostic read matches. Failed write responses stop remaining creates even when recovered. An uncertain readback blocks automatic retries in that process. Repeating a consumed token returns its receipt; reconnect invalidates plans. After a process restart, inspect attempted IDs and the complete selected library before proposing a new import. Never treat a lost response as proof that nothing was created.

## Organization and metadata

For missing bibliographic information, use the `readcube-metadata-repair` skill in the optional companion plugin `literature-scout` when it is installed; with or without it, follow this order: OpenAlex first, scite only if still needed, then an available main PDF. Target ordered authors (last author derived), title, journal/conference venue, year, abstract and DOI. Leave unresolved fields empty; related preprint metadata must not overwrite conference-version details.

For library-wide tag consolidation/restoration, ordinary-list flattening or empty-list deletion, smart-list edits/sharing/deletion, duplicate inspection, flags/colors/DOI correction, declared custom fields, shared-library settings, cross-library copies, or offline bulk review, read [management.md](references/management.md). These 0.11.0 workflows have source-backed implementations and synthetic failure tests, not blanket live mutation acceptance. Paper deletion/restore/merge, moves and broader library administration remain unavailable. Never substitute these operations for one another.

For a genuinely DOI-less paper, use `preview_manual_record` with explicit title/authors/year/journal/date from inspected evidence and a complete-library scan budget. Missing bibliographic values use explicit empty strings/arrays, not invented values. Same-title records with missing author/year evidence and exact normalized title/author/year candidates block creation for review. `confirm_manual_record` disables resolution/merge/file acquisition and verifies the exact attempted record, metadata and absence of identifiers. Preserve the receipt; `reconcile_manual_record_receipt` is read-only after restart and cannot override contradictory acknowledgement evidence. Numeric/string publication years are the sole observed normalization exception. Add verified source identifiers afterward through an explicit metadata repair if appropriate.

Use `preview_organization_change` for one explicit action: create/rename/reparent a list, add/remove/move selected memberships, add/remove/rename selected tags, set a rating from 1–5 (or null to clear), or repair bibliographic fields. Reparenting requires an existing parent or explicit null and rejects cycles. Tag removal/rename affect only named records; moves verify the destination before removing only approved sources. Metadata repair requires verified evidence. `repair-metadata` covers nonempty title/authors/journal; `repair-record-fields` covers year/volume/issue/pages/abstract, PMID/PMCID/arXiv and documented custom bibliographic date/URL/publisher/short-title/language. Date changes require a matching explicit year. Empty strings explicitly clear supported fields; ReadCube removes those keys. Unknown existing fields must survive. This legacy tool does not support DOI replacement, collection-defined fields or deletion. Use the separate [management workflows](references/management.md) for eligible same-work DOI correction, declared text fields and empty-list deletion; paper deletion remains unsupported.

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
