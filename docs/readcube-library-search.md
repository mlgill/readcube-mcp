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
