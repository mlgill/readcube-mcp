# Library filters and private local text search

`searchLibrary` combines explicit list/tag/author/year/journal/rating/read-state,
file/PDF-presence and annotation-presence filters. Filters are ANDed; every
requested list and tag must match. Author/journal use case-insensitive substring
matching. Tags/list IDs are exact. Rating/read state remain separate signals.
Missing/null metadata is unknown, never silently false. Unknown cases are
reported by record ID and prevent a complete-result claim.

Two bounded full-record scans must agree before returning results. `scanPapers`
shares the existing parser, cursor and pagination protections with ordinary
search, but keeps projected article/user/file/custom metadata for filtering and
bibliography. Unknown top-level ownership fields are not retained. Cursors bind
to projection as well as the original query. The adapter performs no per-paper
network reads. The explicit page budget applies separately to each scan (1–50
pages, 1–100 records/page). Partial scans/results cannot prove absence; truncated
results and missing metadata are explicit. Agreement is a bounded stability
check, not an atomic service snapshot. `readCompleteLibrary` offers the same
full projection to callers requiring completeness and discards incomplete cursors.

## Local PDF/record-note index

`buildTextIndex` requires an explicit new absolute destination and a supplied
snapshot: library/record identity, observation time, completeness, title, record
notes, and every expected PDF's hash, exact bytes and verified local path (or
explicit null when unavailable). Construct this snapshot from fresh current
service records and verified local downloads. Never use the legacy SQLite
database. Caller-supplied metadata is not independent evidence of current
ReadCube freshness, and this API does not download or enumerate a library.

Supply the absolute path of an already installed `pdftotext` executable, plus
file-byte/page/text-byte budgets. Each regular, nonsymlink source must match its
expected SHA-256 and size, parse as PDF, and retain its hash after extraction.
Text is split into physical PDF pages; results use one-based page numbers.
Unreadable files, absent local sources, exhausted page budgets and textless
pages remain explicit coverage gaps. Textless pages may need OCR; no OCR is
available here. Record notes are indexed separately with no invented page.
Annotation notes/highlight context are not part of this index yet.

The generation directory is created with mode 0700 and its JSON with 0600.
It contains private extracted full text, notes and local paths: choose local
storage appropriate for that sensitivity. Existing destinations are never
overwritten, index symlinks are rejected, and missing parents are not created.
No external service, model, embeddings or default storage location is used.

`searchTextIndex` requires a new current scoped snapshot on every query and
explicit index/source byte, result and passage budgets. It excludes removed
records, changed/removed hashes, changed local bytes/paths and changed record
notes. A partial current snapshot cannot prove removal; omitted records are
excluded and scope remains incomplete. Current titles replace old titles in
results. Coverage distinguishes no matches from missing/stale/unindexed sources.
An empty complete supplied scope is distinguishable from an unavailable PDF.

Queries use either an exact case-insensitive whitespace-normalized phrase or
ANDed case-insensitive substrings within one page/note. Results identify the
record, PDF hash, physical page and bounded passage. They are lexical results,
not semantic relevance scores. Complete local-scope absence is not a claim
about files outside the supplied snapshot or every possible interpretation of
a PDF's text.

Refresh by publishing a new generation from the complete current snapshot.
Removed records/files/notes are absent from the new generation, and freshness
checks suppress them even when querying an older generation. Older private
generations remain recoverable; deletion/retention is a separate explicit local
cleanup choice. Indexing needs no ReadCube mutations or authentication itself.

## Semantic retrieval boundary

A later semantic adapter needs an explicitly chosen local model/runtime,
storage location, model fingerprint, embedding dimension and indexing scope.
Each chunk must retain record/hash/page provenance; changed model or source
fingerprints require a new generation. Hybrid ranking should retain lexical
evidence and clearly identify conceptual matches. No existing approved model
configuration was established for this work; this is design only, and no
semantic retrieval capability is claimed. Evaluate known phrases, conceptual
queries and deliberately absent queries on a small user-reviewed scope before
enabling semantic retrieval or broad live indexing.

Real-executable tests explicitly locate an already installed `pdftotext` on the
test process's absolute PATH entries. When absent, those tests visibly skip with
a coverage-unavailable reason; no software is installed. Schema, notes-only,
unavailable-source and invalid-source checks still run without Poppler. Runtime
indexing always requires the caller's explicit absolute executable path.
# Service-backed scoped snapshots and concept expansion

`text-snapshot.ts` adds reusable build/query orchestration over exact selected current records. `buildCurrentTextIndex`, `searchCurrentTextIndex` and `searchCurrentConceptIndex` take an explicit library, 1–100 unique record IDs and explicit local-file bindings (record ID, attached SHA-256, absolute path), plus the existing extraction/search budgets. They do not discover local paths or download files. Two independent current service reads must agree on selected title, record notes and PDF descriptors; library/record/session mismatches fail closed. Only current attached PDF hashes can bind local files. Unknown note/file-type projections are reported as incomplete, not silently treated as empty. Missing local PDFs remain in coverage with null paths. Build/search independently verify the local bytes using the recorded size/hash. The helper establishes fresh selected-record service evidence, not an atomic whole-library snapshot.

Refresh uses a new explicitly selected directory. Query with the intended current record scope; removed records are suppressed and publishing that scope omits them from the new generation. Old generations remain private and recoverable. Service errors stop the operation, never manufacture an empty snapshot. A deleted selected record is reported explicitly; remove obsolete bindings after exact-state reconciliation. This does not mutate library files, records or notes.

`searchConceptTextIndex` and its service-backed wrapper implement **explicit conceptual query expansion**, not semantic similarity. Supply 1–10 labeled concept groups, each with 1–20 reviewed alternative terms/phrases. Alternatives within a group are ORed; every group must match on the same physical PDF page or record note. Matching is case-insensitive, whitespace-normalized and word-bounded. Results preserve exactly which alternatives matched. For example, “protein local geometry” may be reviewed as `amino acid` OR `protein`, and “learned representation” as `convolutional` OR `neural network`. A match establishes those phrases, not that the paper answers a conceptual question. A miss establishes only absence of the supplied expansions within the indexed scope, never conceptual absence. There is no automatic synonym dictionary, ranking model, embedding provider or external request.

## Scoped live acceptance, 2026-10-04

Read-only current-service acceptance selected three attached PDFs covering cardiac MRI segmentation, chemistry sequence models and protein environment representations. Exact recorded hashes/sizes matched downloaded originals. All 67 physical pages indexed successfully; one actual record note also indexed. Three PDF phrase queries and one note phrase query returned correct record/page or note provenance. Current title/DOI lookups and combined file-presence/PDF filters matched expected current records. The explicitly reviewed protein/representation concept groups matched the protein paper; its rendered first page independently confirmed title/DOI and subject matter.

Two source records omit the notes field. Their unknown projection remains visible and prevents a complete-scope claim despite complete PDF extraction. A fully known one-paper PDF/notes scope returned the expected absent-query outcome. An explicitly simulated narrower local scope suppressed an omitted record and published a new generation without it; this was not a live record deletion. Synthetic tests additionally verify changed notes, hashes, paths, missing files, malformed PDFs, symlinks, source races and session changes. Private originals, passages, snapshots and receipts are stored only in an explicitly selected user-state directory, not this repository. No library writes, mass indexing, scheduling or external models occurred.

OCR remains unavailable in these tools. The selected text-bearing PDFs did not require it; textless pages remain visible coverage gaps. No OCR dependency was installed. Native/local OCR would need a separate explicit implementation and scanned-page accuracy/layout evaluation; a local compiler's presence is not evidence of a usable OCR pipeline.
