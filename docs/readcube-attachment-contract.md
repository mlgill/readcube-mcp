# Document acquisition, attachment, and save boundaries

This implementation adds reusable source-acquisition, local-file attachment, and save coordinators. It does not establish live upload acceptance, discover every publisher file, bypass access controls, or claim workbook semantic parsing.

## Published contract evidence

The current public ReadCube web application was inspected without authentication or library mutations:

- [Import/file job implementation](https://app.readcube.com/chunk-T34E3OLF.js): `createUpload(hash)` for an existing item calls `dataItem.addFile(collectionId,itemId,{file_name,file_size,primary:false,hash,resolve:false,skip_resolve:true,merge:false,source_url})`. A returned `item` completes the attachment. Otherwise `upload_id` and `upload_url` initiate bytes upload. A completed pending upload is finalized by calling the same hash-based `createUpload` again.
- [Service and raw uploader implementation](https://app.readcube.com/chunk-2M5BD7G4.js): `addFile` posts to `/collections/{library}/items/{item}/add_file`; `uploadsPending` reads `/collections/{library}/items/uploads_pending`. The uploader sends the raw file by PUT with `Accept: application/json` and PDF or octet-stream content type, completing on HTTP 200. The browser's cookie behavior is not copied to outbound signed uploads.
- [File panel](https://app.readcube.com/chunk-EDOA2YMD.js): `setPrimary(file)` calls `dataItem.setPrimary(collectionId,itemId,{hash:file.sha256})`. The service posts this body to `/items/{item}/set_primary`. Attaching a PDF is not the same as making it primary.

No exact upload origin was found in the recursively referenced public application bundles or its restrictive frame-only CSP. Consequently the production upload-host allowlist is deliberately empty: both preview/confirmation and the transport block before initiating a reservation. Download CDN authorization is not upload authorization. An approved instrumented target test must establish the exact signed upload origin before enabling it; the same test must check actual attachment/finalization/promotion response shapes and descriptor role changes.

## Acquisition

`resolveDocumentInput` routes DOI, supplied public URL, or absolute local-file inputs. It does not perform source discovery. DOI paths preserve suffix punctuation and dot segments through encoding.

Publisher/open-repository discovery remains an inspected-source workflow: supply the exact candidate URL, explicit approved origins, byte/redirect budgets, DOI/version evidence, and the checked/inaccessible/failed source inventory. `DocumentAcquisitions` downloads that selected source without ReadCube cookies or other credentials. Every redirect is manually checked; all DNS answers must be public, and a checked address is pinned to the TLS socket to prevent DNS rebinding. Local/internal destinations, IP-literal hosts, login/HTML responses, wrong PDF media types, oversized bytes, invalid PDFs, and expected hash/size mismatches fail closed. Files publish atomically without overwriting an existing path.

PDFs receive structural parsing, not automatic paper-identity extraction. ZIPs receive bounded local/central-directory, decompression, size and CRC checks; unsupported encrypted/multipart/ZIP64 archives fail. XLSX additionally requires workbook container entries, but workbook XML/relationships semantics are not parsed. Caller-confirmed identity/version evidence remains clearly separate from these format checks. Query-bearing download URLs remain private; public provenance and persisted attachment source URLs omit queries.

## Attachment and role verification

`AttachmentPlans.preview` binds the exact active record/DOI, local bytes/hash, version, role, session, and current primary. Replacing an existing different primary requires the explicit `replace-exact-previewed` policy and approval of that displayed hash. Existing equal content is not reuploaded or renamed: its saved original filename is reported.

Confirmation rereads the record and local bytes. An approved upload has distinct initiation, immutable bytes upload, one pending-state read, hash finalization, descriptor verification, optional primary promotion, and independent saved-file redownload equivalence. Supplements must retain the original primary hash/type and have the known `supplement` descriptor role. A primary must have the selected primary hash, PDF primary type and `article` role. Unknown role labels are not inferred from extension, file order, or `primary:false`.

Prior descriptors, unrelated record fields, and the exact expected descriptor set are preserved. Raw contradictory identities/merge acknowledgements cannot be hidden by malformed metadata or erased by readback recovery. Receipts retain exact IDs/hash/bytes, upload ID when known, before/verified descriptor and primary ledgers, source/version/role, sanitized failure causes, and byte-equivalence status; signed upload URLs never leave the in-memory dispatch scope.

No timers or automatic retry loops exist. A pending receipt resumes by reading the known upload once. Lost PUT acknowledgement can progress only from an observed completed matching hash; bytes are never retransmitted. Lost initiation/finalization is reconciled by exact saved descriptor/bytes without replaying that request. Contradictory replies require manual reconciliation. Approval tokens and automatic resume are process-local; preserve receipts before restarting, then inspect exact recorded IDs/hashes/upload state rather than assuming a fresh plan is safe.

## Combined save

`PaperSavePlans` coordinates existing-record selection or a separate guarded DOI import, already-acquired/supplied local files, verified attachments, and explicit additive list/tag actions. Every local file is rechecked before record creation. The original approval binds the first attachment token and a full expected record/descriptor/primary ledger; only independently verified own changes update that ledger. Each later organization preview is checked against the approved record and selected list metadata before dispatch. Nested import/organization receipts and all requested file/organization targets are retained for partial-outcome reconciliation.

An unavailable primary requires explicit evidence and may save the record and available requested steps, but yields terminal `partial`, never complete-file success. Incomplete source coverage is also `partial`; uninspected supplements are never treated as absent. Lost/rejected responses stop dependent steps even after exact attachment recovery; an explicit resume is required. Uncertain imports retain attempted IDs and are not retried. No ordinary record/list/file deletion or rollback cleanup occurs. Terminal partial receipts cannot acquire new unapproved files through resume; inspect new evidence and create a new explicitly scoped plan.

## Validation status

Synthetic tests cover normal and interrupted uploads, pending resume without replay, identity/schema contradictions, descriptor/role damage, exact hash dedup with original-name preservation, changed local/record/session preconditions, archive marker forgery and CRC inconsistency, public DNS/redirect rejection, DOI punctuation/dot-segment preservation, multi-file save ledgers, unavailable primary, and retained uncertain import/nested organization receipts. These tests are not live upload/provider acceptance.
