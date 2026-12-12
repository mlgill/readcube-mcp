# Document acquisition, attachment, and save boundaries

This implementation supplies reusable source acquisition, local-file attachment and save coordinators. Scoped live attachment acceptance is recorded below; it does not discover every publisher file, bypass access controls or claim workbook semantic parsing.

## Published contract evidence

The current public ReadCube web application was inspected without authentication or library mutations:

- [Import/file job implementation](https://app.readcube.com/chunk-T34E3OLF.js): `createUpload(hash)` for an existing item calls `dataItem.addFile(collectionId,itemId,{file_name,file_size,primary:false,hash,resolve:false,skip_resolve:true,merge:false,source_url})`. A returned `item` completes the attachment. Otherwise `upload_id` and `upload_url` initiate bytes upload. A completed pending upload is finalized by calling the same hash-based `createUpload` again.
- [Service and raw uploader implementation](https://app.readcube.com/chunk-2M5BD7G4.js): `addFile` posts to `/collections/{library}/items/{item}/add_file`; `uploadsPending` reads `/collections/{library}/items/uploads_pending`. The uploader sends the raw file by PUT with `Accept: application/json` and PDF or octet-stream content type, completing on HTTP 200. The browser's cookie behavior is not copied to outbound signed uploads.
- [File panel](https://app.readcube.com/chunk-EDOA2YMD.js): `setPrimary(file)` calls `dataItem.setPrimary(collectionId,itemId,{hash:file.sha256})`. The service posts this body to `/items/{item}/set_primary`. Attaching a PDF is not the same as making it primary.

Public bundles did not establish an upload origin, so attachment initiation was kept disabled. Authorized scoped live tests subsequently observed signed uploads to exactly `https://s3.amazonaws.com/sync.objects.readcube.com/<key>`. Initiation is now enabled only for this host and bucket-path prefix with a nonempty key, HTTPS and no credentials, port or fragment in the URL. No cookie/authorization header is forwarded and no redirect is followed. Other S3 buckets and lookalike prefixes fail closed. Download CDN authorization is not upload authorization.

## Acquisition

`resolveDocumentInput` routes DOI, supplied public URL, or absolute local-file inputs. It does not perform source discovery. DOI paths preserve suffix punctuation and dot segments through encoding.

Publisher/open-repository discovery remains an inspected-source workflow: supply the exact candidate URL, explicit approved origins, byte/redirect budgets, DOI/version evidence, and the checked/inaccessible/failed source inventory. `DocumentAcquisitions` downloads that selected source without ReadCube cookies or other credentials. Every redirect is manually checked; all DNS answers must be public, and a checked address is pinned to the TLS socket to prevent DNS rebinding. Local/internal destinations, IP-literal hosts, login/HTML responses, wrong PDF media types, oversized bytes, invalid PDFs, and expected hash/size mismatches fail closed. Files publish atomically without overwriting an existing path.

PDF acquisition receives structural parsing; the separate source inspector extracts candidate identity evidence for explicit confirmation. ZIPs receive bounded local/central-directory, decompression, size and CRC checks; unsupported encrypted/multipart/ZIP64 archives fail. XLSX additionally requires workbook container entries, but workbook XML/relationships semantics are not parsed. Caller-confirmed identity/version evidence remains separate from format checks. Signed/unknown queries remain private; public provenance retains only known public PLOS identifier/type query parameters.

## Attachment and role verification

`AttachmentPlans.preview` binds the exact active record/library and DOI or explicit DOI-less matching title, local bytes/hash, version, role, session and current primary. Replacing an existing different primary requires the explicit `replace-exact-previewed` policy and approval of that displayed hash. Existing equal content is not reuploaded or renamed: its saved original filename is reported.

Confirmation rereads the record and local bytes. An approved upload has distinct initiation, immutable bytes upload, one pending-state read, hash finalization, descriptor verification, optional primary promotion, and independent saved-file redownload equivalence. Supplements must retain the original primary hash/type and have the known `supplement` descriptor role. A primary must have the selected primary hash, PDF primary type and `article` role. Unknown role labels are not inferred from extension, file order, or `primary:false`.

Prior descriptors, unrelated record fields, and the exact expected descriptor set are preserved. Raw contradictory identities/merge acknowledgements cannot be hidden by malformed metadata or erased by readback recovery. Receipts retain exact IDs/hash/bytes, upload ID when known, before/verified descriptor and primary ledgers, source/version/role, sanitized failure causes, and byte-equivalence status; signed upload URLs never leave the in-memory dispatch scope.

No timers or automatic retry loops exist. A pending receipt resumes by reading the known upload once. Lost PUT acknowledgement can progress only from an observed completed matching hash; bytes are never retransmitted. Lost initiation/finalization is reconciled by exact saved descriptor/bytes without replaying that request. Contradictory replies require manual reconciliation. Approval tokens and automatic resume are process-local; preserve receipts before restarting, then inspect exact recorded IDs/hashes/upload state rather than assuming a fresh plan is safe.

## Combined save

`PaperSavePlans` coordinates existing-record selection or a separate guarded DOI import, already-acquired/supplied local files, verified attachments, and explicit additive list/tag actions. Every local file is rechecked before record creation. The original approval binds the first attachment token and a full expected record/descriptor/primary ledger; only independently verified own changes update that ledger. Each later organization preview is checked against the approved record and selected list metadata before dispatch. Nested import/organization receipts and all requested file/organization targets are retained for partial-outcome reconciliation.

An unavailable primary requires explicit evidence and may save the record and available requested steps, but yields terminal `partial`, never complete-file success. Incomplete source coverage is also `partial`; uninspected supplements are never treated as absent. Lost/rejected responses stop dependent steps even after exact attachment recovery; an explicit resume is required. Uncertain imports retain attempted IDs and are not retried. No ordinary record/list/file deletion or rollback cleanup occurs. Terminal partial receipts cannot acquire new unapproved files through resume; inspect new evidence and create a new explicitly scoped plan.

## Validation status

Synthetic tests cover normal and interrupted uploads, pending resume without replay, identity/schema contradictions, descriptor/role damage, exact hash dedup with original-name preservation, changed local/record/session preconditions, archive marker forgery and CRC inconsistency, public DNS/redirect rejection, DOI punctuation/dot-segment preservation, multi-file save ledgers, unavailable primary, and retained uncertain import/nested organization receipts. These tests are not live upload/provider acceptance.

Authorized live tests separately verified two existing intake records' primary PDFs, a newly imported open-access paper's primary/PDF/XLSX supplements, and supplied synthetic DOI-less PDFs. Saved descriptor roles, primary state and redownloaded exact sizes/hashes agreed. The publisher lists 24 supplements; only two were selected for this test, so the combined save correctly remains partial for source coverage. The inaccessible ACM publisher also remains explicit, despite a verified repository PDF.

Some initial attachment acknowledgements failed the old full-record response parser. Exact subsequent record/role/byte readback verified those writes; receipts retained the failure and dependent steps required explicit resume. POST attachment acknowledgements now validate status and exact item identity without requiring the full GET projection; raw contradictory identity/merge evidence remains a hard failure, and full GET plus redownload verification is unchanged. Sparse acknowledgement coverage is regression-tested; it is not a claim about a specific missing field in an uncaptured response.

On the DOI-less synthetic fixture, existing-file primary promotion and restoration both verified with two `set_primary` requests and no reupload. The old primary was demoted to supplement and restored afterward; all other projected metadata and file bytes remained unchanged. Private test IDs, signed URLs, local files and receipts are excluded from the repository.

A deliberate lost acknowledgement after one successful PUT produced an uncertain receipt with the exact known upload ID. After the first process ended, a separate explicit reconciliation read found the same hash completed and the record unchanged. It finalized the original request once, then verified the new supplement by exact descriptor/role, preserved original primary/metadata and redownloaded bytes. Totals were one initiation, one PUT and one finalization, with zero retransmissions. This is restart-assisted exact-state recovery, not a live proof of the process-local resume API; the latter retains synthetic fault coverage.
